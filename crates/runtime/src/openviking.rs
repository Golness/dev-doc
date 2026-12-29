//! Bounded OpenViking network executions; durable state transitions stay in core.
mod database;
mod managed;
mod standards;
use super::errors::import_code;
use database::Database;
use dev_doc_core::jobs::{ImportPhase, JobStatus};
use dev_doc_core::openviking::{self as domain, Failure, ImportError, ImportRecord, Source};
use dev_doc_protocol::control::OpenVikingWorker;
use dev_doc_protocol::http::ErrorCode;
use dev_doc_protocol::openviking::{
    CheckReply, Command, Connection, ImportReply, ImportState, Receipt, RemoteFile, Selection,
};
use reqwest::{Client, Method};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::{Mutex, Semaphore, watch},
    task::JoinSet,
};

const MAX_IDENTITY_BYTES: usize = 120;
const MAX_INDEX_TASK_ID_BYTES: usize = 256;
const AUTH_API_KEY: &str = "apiKey";
const IMPORT_TEXT_MAX_BYTES: usize = 256 * 1024;
const UPSTREAM_RESPONSE_MAX_BYTES: usize = 2 * 1024 * 1024;

type Result<T> = std::result::Result<T, ImportError>;
fn fail(code: Failure) -> ImportError {
    ImportError::Rejected(code)
}
/// Diagnostics expose only static operation identity, stable code and a classified cause.
pub(super) fn diagnostic(operation: &'static str, error: &ImportError) -> String {
    use std::error::Error;
    let mut source = error.source();
    let mut category = "domain";
    while let Some(cause) = source {
        let classified = if let Some(network) = cause.downcast_ref::<reqwest::Error>() {
            Some(if network.is_timeout() {
                "network-timeout"
            } else if network.is_connect() {
                "network-connect"
            } else if network.is_decode() {
                "network-decode"
            } else {
                "network"
            })
        } else if cause.is::<std::io::Error>() {
            Some("io")
        } else if cause.is::<serde_json::Error>() {
            Some("json")
        } else if cause.is::<tokio::task::JoinError>() {
            Some("task")
        } else {
            None
        };
        if let Some(value) = classified {
            category = value;
            break;
        }
        source = cause.source();
    }
    if matches!(error, ImportError::Storage(_)) {
        category = "sqlite";
    }
    let stage = match error {
        ImportError::External { operation, .. } | ImportError::Execution { operation, .. } => {
            *operation
        }
        _ => operation,
    };
    format!(
        "devdoc operation={stage} code={} cause={category}",
        error.code()
    )
}
pub(super) fn diagnose(operation: &'static str, error: &ImportError) {
    eprintln!("{}", diagnostic(operation, error));
}
async fn database<T: Send + 'static>(
    owner: Arc<Database>,
    work: impl FnOnce(&mut domain::Imports) -> Result<T> + Send + 'static,
) -> Result<T> {
    owner.call(work).await
}
fn source(selection: Selection) -> Result<Source> {
    if selection.id.is_empty()
        || selection.id.len() > dev_doc_protocol::http::MAX_WORKSPACE_ID_BYTES
        || !Path::new(&selection.workspace).is_absolute()
    {
        return Err(fail(Failure::InvalidInput));
    }
    Ok(Source {
        workspace_id: selection.id,
        workspace_name: selection.workspace_name,
        workspace: selection.workspace.into(),
        project_path: selection.expected_project_path,
        directory: selection.directory,
        path: selection.path,
    })
}
fn validate(connection: &Connection) -> Result<()> {
    let url = reqwest::Url::parse(&connection.base_url)
        .map_err(|source| Failure::ConfigInvalid.with_source("validate", source))?;
    let segment = |s: &str| {
        !s.is_empty()
            && s.len() <= MAX_IDENTITY_BYTES
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && !s.contains("..")
    };
    let root = connection
        .root_uri
        .strip_prefix("viking://resources/")
        .filter(|s| s.split('/').all(segment));
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || connection.base_url.len() > dev_doc_protocol::openviking::MAX_SERVICE_URL_BYTES
        || root.is_none()
        || connection.root_uri != dev_doc_protocol::openviking::RESOURCE_ROOT
        || !segment(&connection.account)
        || !segment(&connection.user)
        || !matches!(connection.auth_mode.as_str(), "identity" | AUTH_API_KEY)
        || connection.api_key.len() > dev_doc_protocol::openviking::MAX_SECRET_BYTES
        || connection.api_key.contains(['\r', '\n'])
        || (connection.auth_mode == AUTH_API_KEY && connection.api_key.is_empty())
    {
        return Err(fail(Failure::ConfigInvalid));
    }
    Ok(())
}
fn target(connection: &Connection) -> String {
    domain::digest(format!(
        "{}\0{}\0{}\0{}\0{}\0{}",
        connection.base_url,
        connection.auth_mode,
        connection.account,
        connection.user,
        connection.root_uri,
        domain::digest(&connection.api_key)
    ))
}

/// Convert domain receipts explicitly; protocol types cannot become the state authority.
fn import_reply(
    record: Option<ImportRecord>,
    skipped: bool,
    remote: Option<RemoteFile>,
) -> Result<Value> {
    let record = record
        .map(|record| {
            let state = match record.state {
                JobStatus::Queued => ImportState::Queued,
                JobStatus::Running => ImportState::Running,
                JobStatus::Succeeded => ImportState::Succeeded,
                JobStatus::Failed => ImportState::Failed,
                JobStatus::Interrupted => ImportState::Interrupted,
                JobStatus::Cancelling => return Err(fail(Failure::InvalidState)),
            };
            Ok(Receipt {
                id: record.id,
                path: record.path,
                hash: record.hash,
                state,
                phase: record.phase.as_str().into(),
                original_uri: record.original_uri,
                indexed_uri: record.indexed_uri,
                error: record.error,
                attempt: record.attempt,
                updated_at: record.updated_at,
            })
        })
        .transpose()?;
    serde_json::to_value(ImportReply {
        record,
        skipped,
        remote,
    })
    .map_err(|source| Failure::InvalidResponse.with_source("import_reply", source))
}

pub(super) struct Service {
    limits: OpenVikingWorker,
    database: Arc<Database>,
    managed: Arc<managed::Managed>,
    topics: Mutex<standards::Cache>,
    client: Client,
    jobs: Mutex<JoinSet<()>>,
    slots: Arc<Semaphore>,
    requests: Arc<Semaphore>,
    mutations: Mutex<()>,
    stop: AtomicBool,
    cancel: watch::Sender<bool>,
}
impl Service {
    pub(super) async fn new(path: PathBuf, limits: OpenVikingWorker) -> Result<Arc<Self>> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_millis(limits.connect_ms))
            .build()
            .map_err(|source| Failure::Unavailable.with_source("new", source))?;
        let (cancel, _) = watch::channel(false);
        Ok(Arc::new(Self {
            limits,
            managed: managed::Managed::new(
                path.parent()
                    .ok_or_else(|| fail(Failure::Storage))?
                    .join("openviking"),
                limits,
            ),
            database: Database::open(path).await?,
            client,
            topics: Mutex::default(),
            jobs: Mutex::new(JoinSet::new()),
            slots: Arc::new(Semaphore::new(limits.imports)),
            requests: Arc::new(Semaphore::new(limits.requests)),
            mutations: Mutex::new(()),
            stop: AtomicBool::new(false),
            cancel,
        }))
    }
    pub(super) async fn close(&self) -> Result<()> {
        self.stop.store(true, Ordering::Release);
        self.cancel.send_replace(true);
        let mut jobs = self.jobs.lock().await;
        let mut failed = None;
        while let Some(result) = jobs.join_next().await {
            if let Err(source) = result {
                failed = Some(Failure::TaskFailed.with_source("join imports", source));
            }
        }
        drop(jobs);
        let managed = self.managed.close().await;
        self.database.close().await?;
        managed?;
        if let Some(error) = failed {
            return Err(error);
        }
        Ok(())
    }
    pub(super) async fn execute(self: &Arc<Self>, command: Command) -> Result<Value> {
        if self.stop.load(Ordering::Acquire) {
            return Err(fail(Failure::Interrupted));
        }
        let _request = self
            .requests
            .clone()
            .try_acquire_owned()
            .map_err(|source| Failure::Busy.with_source("execute", source))?;
        match command {
            Command::ManagementStatus { python_path } => self.managed.status(&python_path).await,
            Command::StartManaged { management } => self.managed.start(management).await,
            Command::StopManaged => self.managed.stop().await,
            Command::DoctorManaged { management } => self.managed.doctor(management).await,
            Command::Check { connection } => {
                validate(&connection)?;
                Ok(json!(self.check(&connection).await))
            }
            Command::Standards { connection } => {
                validate(&connection)?;
                self.standards(&connection, None).await
            }
            Command::StandardsRevision { connection } => {
                validate(&connection)?;
                Ok(json!(self.publication(&connection).await?.revision()))
            }
            Command::StandardTopics {
                stage,
                projects,
                resolve,
                connection,
                paths,
                codes,
            } => {
                validate(&connection)?;
                self.standards(
                    &connection,
                    Some(standards::Topics {
                        stage,
                        paths,
                        codes,
                        projects,
                        resolve,
                    }),
                )
                .await
            }
            Command::FindStandards {
                stage,
                connection,
                query,
                entries,
            } => {
                validate(&connection)?;
                self.find_standards(&connection, &query, &entries, stage)
                    .await
            }
            Command::Status {
                connection,
                selection,
            } => {
                validate(&connection)?;
                let source = source(selection)?;
                let target = target(&connection);
                let root = connection.root_uri.clone();
                let (record, uri) = database(self.database.clone(), move |db| {
                    Ok((
                        domain::status(db, &source, &target)?,
                        source.remote_uri(db, &root)?,
                    ))
                })
                .await?;
                let mut remote = self.remote_file(&connection, &uri).await?;
                let mut record = record.filter(|item| item.indexed_uri == uri);
                if let Some(item) = &record
                    && item.state == JobStatus::Succeeded
                {
                    let hash = if remote.exists {
                        self.remote_hash(&connection, &uri).await?
                    } else {
                        None
                    };
                    remote.exists = hash.is_some();
                    if hash.as_ref() != Some(&item.hash) {
                        record = None;
                    }
                }
                import_reply(record, false, Some(remote))
            }
            Command::Remove {
                connection,
                selection,
                expected_uri,
            } => {
                validate(&connection)?;
                let _mutation = self
                    .mutations
                    .try_lock()
                    .map_err(|source| Failure::Busy.with_source("execute", source))?;
                let source = source(selection)?;
                let destination = target(&connection);
                let root = connection.root_uri.clone();
                let uri = database(self.database.clone(), move |db| {
                    let uri = source.remote_uri(db, &root)?;
                    if uri != expected_uri {
                        return Err(fail(Failure::TargetChanged));
                    }
                    domain::ensure_removable(db, &destination, &uri)?;
                    Ok(uri)
                })
                .await?;
                if self.remote_file(&connection, &uri).await?.exists {
                    let (status, _) = self
                        .send(
                            &connection,
                            Method::DELETE,
                            "/api/v1/fs",
                            &[("uri", &uri), ("recursive", "false"), ("wait", "false")],
                            None,
                            self.limits.metadata_ms,
                        )
                        .await?;
                    // Another caller may have removed the file after our existence check.
                    if !(200..300).contains(&status) && status != 404 {
                        return Err(fail(if status == 409 {
                            Failure::Conflict
                        } else {
                            Failure::Upstream
                        }));
                    }
                }
                let remote = self.remote_file(&connection, &uri).await?;
                if remote.exists {
                    return Err(fail(Failure::RemoveFailed));
                }
                let target = target(&connection);
                database(self.database.clone(), move |db| {
                    domain::removed(db, &target, &uri)
                })
                .await?;
                import_reply(None, false, Some(remote))
            }
            Command::Import {
                connection,
                selection,
                expected_text,
            } => {
                validate(&connection)?;
                let _mutation = self
                    .mutations
                    .try_lock()
                    .map_err(|source| Failure::Busy.with_source("execute", source))?;
                if expected_text.len() > IMPORT_TEXT_MAX_BYTES {
                    return Err(fail(Failure::FileTooLarge));
                }
                let permit = self
                    .slots
                    .clone()
                    .try_acquire_owned()
                    .map_err(|source| Failure::Busy.with_source("execute", source))?;
                let source = source(selection)?;
                let target = target(&connection);
                let root = connection.root_uri.clone();
                let (mut prepared, source, target, root) =
                    database(self.database.clone(), move |db| {
                        let prepared =
                            domain::prepare(db, &source, &target, &root, &expected_text)?;
                        Ok((prepared, source, target, root))
                    })
                    .await?;
                if !prepared.execute && prepared.record.state == JobStatus::Succeeded {
                    match self
                        .remote_hash(&connection, &prepared.record.indexed_uri)
                        .await?
                    {
                        Some(hash) if hash != prepared.record.hash => {
                            return Err(fail(Failure::Conflict));
                        }
                        Some(_) => {}
                        None => {
                            prepared = database(self.database.clone(), move |db| {
                                domain::restore_missing(db, &source, &target, &root, &prepared)
                            })
                            .await?;
                        }
                    }
                }
                let result = import_reply(Some(prepared.record.clone()), !prepared.execute, None)?;
                if prepared.execute {
                    if self.stop.load(Ordering::Acquire) {
                        self.stage(
                            &prepared.record,
                            JobStatus::Interrupted,
                            ImportPhase::Queued,
                            Some(Failure::Interrupted.code()),
                        )
                        .await?;
                        return Err(fail(Failure::Interrupted));
                    }
                    let service = self.clone();
                    let mut jobs = self.jobs.lock().await;
                    // Admission and shutdown share this lock: no task may outlive close().
                    if self.stop.load(Ordering::Acquire) {
                        self.stage(
                            &prepared.record,
                            JobStatus::Interrupted,
                            ImportPhase::Interrupted,
                            Some(Failure::Interrupted.code()),
                        )
                        .await?;
                        return Err(fail(Failure::Interrupted));
                    }
                    while let Some(done) = jobs.try_join_next() {
                        if let Err(source) = done {
                            diagnose(
                                "collect imports",
                                &Failure::TaskFailed.with_source("collect imports", source),
                            );
                        }
                    }
                    jobs.spawn(async move {
                        let _permit = permit;
                        let record = prepared.record;
                        let outcome = service.publish(&connection, &record, &prepared.text).await;
                        let (state, phase, error) = match outcome {
                            Ok(()) => (JobStatus::Succeeded, ImportPhase::Ready, None),
                            Err(ImportError::Rejected(Failure::Interrupted)) => (
                                JobStatus::Interrupted,
                                ImportPhase::Interrupted,
                                Some(Failure::Interrupted.code()),
                            ),
                            Err(ImportError::Rejected(code)) => {
                                (JobStatus::Failed, ImportPhase::Failed, Some(code.code()))
                            }
                            Err(ref cause) => {
                                diagnose("publish", cause);
                                (JobStatus::Failed, ImportPhase::Failed, Some(cause.code()))
                            }
                        };
                        if let Err(cause) = service.stage(&record, state, phase, error).await {
                            diagnose("receipt commit", &cause);
                        }
                    });
                }
                Ok(result)
            }
        }
    }
    async fn stage(
        &self,
        record: &ImportRecord,
        state: JobStatus,
        phase: ImportPhase,
        error: Option<&'static str>,
    ) -> Result<()> {
        let record = record.clone();
        database(self.database.clone(), move |db| {
            domain::progress(db, &record.id, record.attempt, state, phase, error)
        })
        .await
    }

    async fn remote_hash(&self, connection: &Connection, uri: &str) -> Result<Option<String>> {
        let (status, bytes) = self
            .send(
                connection,
                Method::GET,
                "/api/v1/content/download",
                &[("uri", uri)],
                None,
                self.limits.metadata_ms,
            )
            .await?;
        match status {
            200 => Ok(Some(domain::digest(bytes))),
            404 => Ok(None),
            _ => Err(fail(Failure::Upstream)),
        }
    }

    /// Inspect the exact file even when no local receipt exists or indexing failed.
    async fn remote_file(&self, connection: &Connection, uri: &str) -> Result<RemoteFile> {
        let (status, bytes) = self
            .send(
                connection,
                Method::GET,
                "/api/v1/fs/stat",
                &[("uri", uri)],
                None,
                self.limits.read_ms,
            )
            .await?;
        let exists = match status {
            404 => false,
            200 => {
                let payload: Value = serde_json::from_slice(&bytes).map_err(|source| {
                    Failure::InvalidResponse.with_source("remote_file", source)
                })?;
                match payload["result"]["isDir"].as_bool() {
                    Some(false) if payload["status"] == "ok" => true,
                    Some(true) => return Err(fail(Failure::RemoteNotFile)),
                    _ => return Err(fail(Failure::InvalidResponse)),
                }
            }
            _ => return Err(fail(Failure::Upstream)),
        };
        Ok(RemoteFile {
            uri: uri.into(),
            exists,
        })
    }
    /// Read every upstream body within a byte budget. Redirects never receive credentials.
    async fn send(
        &self,
        connection: &Connection,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
        timeout_ms: u64,
    ) -> Result<(u16, Vec<u8>)> {
        if self.stop.load(Ordering::Acquire) {
            return Err(fail(Failure::Interrupted));
        }
        let mut cancel = self.cancel.subscribe();
        let mut request = self
            .client
            .request(
                method,
                format!("{}{path}", connection.base_url.trim_end_matches('/')),
            )
            .query(query)
            .timeout(Duration::from_millis(timeout_ms));
        request = request
            .header("X-OpenViking-Account", &connection.account)
            .header("X-OpenViking-User", &connection.user);
        if connection.auth_mode == AUTH_API_KEY {
            request = request.header("X-API-Key", &connection.api_key);
        }
        if let Some(body) = body {
            request = request.json(&body)
        }
        let work = async {
            let mut response = request.send().await.map_err(|e| {
                (if e.is_timeout() {
                    Failure::Timeout
                } else {
                    Failure::Unavailable
                })
                .with_source("send request", e)
            })?;
            let status = response.status().as_u16();
            if matches!(status, 401 | 403) {
                return Err(fail(Failure::Auth));
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|source| Failure::Unavailable.with_source("send", source))?
            {
                if chunk.len() > UPSTREAM_RESPONSE_MAX_BYTES.saturating_sub(bytes.len()) {
                    return Err(fail(Failure::ResponseTooLarge));
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok((status, bytes))
        };
        tokio::select! {result=work=>result,_=cancel.changed()=>Err(fail(Failure::Interrupted))}
    }
    async fn api(
        &self,
        connection: &Connection,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
        timeout_ms: u64,
    ) -> Result<Value> {
        let (status, bytes) = self
            .send(
                connection,
                method,
                &format!("/api/v1{path}"),
                query,
                body,
                timeout_ms,
            )
            .await?;
        if status == 409 {
            return Err(fail(Failure::Conflict));
        }
        if !(200..300).contains(&status) {
            return Err(fail(Failure::Upstream));
        }
        let payload: Value = serde_json::from_slice(&bytes)
            .map_err(|source| Failure::InvalidResponse.with_source("api", source))?;
        if !matches!(payload["status"].as_str(), Some("ok" | "success")) {
            return Err(fail(Failure::Upstream));
        }
        payload
            .get("result")
            .cloned()
            .ok_or_else(|| fail(Failure::InvalidResponse))
    }
    async fn probe(&self, connection: &Connection, path: &str) -> Result<Value> {
        let (status, bytes) = self
            .send(
                connection,
                Method::GET,
                path,
                &[],
                None,
                self.limits.health_ms,
            )
            .await?;
        if !(200..300).contains(&status) {
            return Err(fail(Failure::NotReady));
        }
        serde_json::from_slice(&bytes)
            .map_err(|source| Failure::InvalidResponse.with_source("probe", source))
    }
    async fn check(&self, connection: &Connection) -> CheckReply {
        let (health, ready, system) = tokio::join!(
            self.probe(connection, "/health"),
            self.probe(connection, "/ready"),
            self.api(
                connection,
                Method::GET,
                "/system/status",
                &[],
                None,
                self.limits.health_ms
            )
        );
        let healthy = health
            .as_ref()
            .is_ok_and(|v| matches!(v["status"].as_str(), Some("ok" | "healthy")));
        let ready_value = ready.as_ref().is_ok_and(|v| v["status"] == "ready");
        // Some authentication modes resolve identity from the key and ignore assertion headers.
        let identity_mismatch = health.as_ref().is_ok_and(|v| {
            v["account_id"]
                .as_str()
                .is_some_and(|id| id != connection.account)
                || v["user_id"]
                    .as_str()
                    .is_some_and(|id| id != connection.user)
        }) || system
            .as_ref()
            .is_ok_and(|v| v["user"].as_str().is_some_and(|id| id != connection.user));
        let initialized =
            !identity_mismatch && system.as_ref().is_ok_and(|v| v["initialized"] == true);
        let error = [
            health.as_ref().err(),
            ready.as_ref().err(),
            system.as_ref().err(),
        ]
        .into_iter()
        .flatten()
        .next()
        .map(|e| import_code(e.kind()));
        CheckReply {
            health: healthy,
            ready: ready_value,
            initialized,
            error: if identity_mismatch {
                Some(ErrorCode::OvIdentityMismatch)
            } else {
                error
            },
        }
    }
    async fn publish(
        &self,
        connection: &Connection,
        record: &ImportRecord,
        text: &str,
    ) -> Result<()> {
        self.stage(record, JobStatus::Running, ImportPhase::Checking, None)
            .await?;
        let check = self.check(connection).await;
        if !check.health || !check.ready || !check.initialized {
            let code = match check.error {
                Some(ErrorCode::OvAuth) => Failure::Auth,
                Some(ErrorCode::OvIdentityMismatch) => Failure::IdentityMismatch,
                Some(ErrorCode::OvInterrupted) => Failure::Interrupted,
                Some(ErrorCode::OvUnavailable) => Failure::Unavailable,
                Some(ErrorCode::OvTimeout) => Failure::Timeout,
                _ => Failure::NotReady,
            };
            return Err(fail(code));
        }
        let root = record
            .original_uri
            .rsplit_once('/')
            .map(|(root, _)| root)
            .ok_or_else(|| fail(Failure::InvalidResponse))?;
        match self
            .api(
                connection,
                Method::POST,
                "/fs/mkdir",
                &[],
                Some(json!({"uri":root})),
                self.limits.prepare_ms,
            )
            .await
        {
            Ok(_) | Err(ImportError::Rejected(Failure::Conflict)) => {}
            Err(e) => return Err(e),
        }
        self.stage(record, JobStatus::Running, ImportPhase::Uploading, None)
            .await?;
        let current = self.remote_hash(connection, &record.indexed_uri).await?;
        let receipt = record.clone();
        let (action, current) = database(self.database.clone(), move |db| {
            let action = domain::publication(db, &receipt, current.as_deref())?;
            Ok((action, current))
        })
        .await?;
        let task = match action {
            domain::Publication::Verify(task) => task,
            domain::Publication::Write => {
                let task = self
                    .write_batch(connection, record, text, root, current)
                    .await?;
                let receipt = record.clone();
                database(self.database.clone(), move |db| {
                    domain::acknowledge(db, &receipt, task.as_deref())?;
                    Ok(task)
                })
                .await?
            }
        };
        self.stage(record, JobStatus::Running, ImportPhase::Verifying, None)
            .await?;
        if self
            .remote_hash(connection, &record.indexed_uri)
            .await?
            .as_ref()
            != Some(&record.hash)
        {
            return Err(fail(Failure::OriginalMismatch));
        }
        self.stage(record, JobStatus::Running, ImportPhase::Indexing, None)
            .await?;
        if let Some(id) = task {
            self.observe_index(connection, &id).await?;
        }
        Ok(())
    }

    async fn write_batch(
        &self,
        connection: &Connection,
        record: &ImportRecord,
        text: &str,
        root: &str,
        current: Option<String>,
    ) -> Result<Option<String>> {
        let mut operation = json!({
            "uri": record.indexed_uri, "content": text,
            "mode": if current.is_none() { "create" } else { "replace" },
        });
        match current {
            Some(hash) => operation["expected_sha256"] = json!(hash),
            None => operation["if_absent"] = json!(true),
        }
        // The server checks the byte revision under its file lock before publishing.
        let indexed = self
            .api(
                connection,
                Method::POST,
                "/content/batch-write",
                &[],
                Some(json!({
                    "root_uri": root, "operations": [operation],
                    "wait": true, "defer_processing": false, "skip_conflicts": false,
                })),
                self.limits.publish_ms,
            )
            .await?;
        match indexed.get("task_id").or_else(|| indexed.get("taskId")) {
            None | Some(Value::Null) if indexed.is_object() => Ok(None),
            Some(Value::String(id)) if valid_task_id(id) => Ok(Some(id.clone())),
            _ => Err(fail(Failure::InvalidResponse)),
        }
    }

    async fn observe_index(&self, connection: &Connection, id: &str) -> Result<()> {
        if !valid_task_id(id) {
            return Err(fail(Failure::InvalidResponse));
        }
        let deadline =
            tokio::time::Instant::now() + Duration::from_millis(self.limits.index_timeout_ms);
        loop {
            let task = self
                .api(
                    connection,
                    Method::GET,
                    &format!("/tasks/{id}"),
                    &[],
                    None,
                    self.limits.metadata_ms,
                )
                .await?;
            match task["status"].as_str() {
                Some("completed" | "succeeded" | "success" | "done") => break,
                Some("failed" | "cancelled") => return Err(fail(Failure::IndexFailed)),
                Some("pending" | "queued" | "running" | "processing") => {}
                _ => return Err(fail(Failure::InvalidResponse)),
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(fail(Failure::Timeout));
            }
            let mut cancel = self.cancel.subscribe();
            tokio::select! {_=tokio::time::sleep(Duration::from_millis(self.limits.index_poll_ms))=>{},_=cancel.changed()=>return Err(fail(Failure::Interrupted))}
        }
        Ok(())
    }
}

fn valid_task_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_INDEX_TASK_ID_BYTES
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
