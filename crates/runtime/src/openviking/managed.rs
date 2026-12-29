//! Own only the Python children launched by this Worker. Host resolves general models.
//! The caller passes `database.parent()/openviking` and awaits `close` at Worker exit.
use crate::errors::import_code;
use dev_doc_core::openviking::{Failure, ImportError};
use dev_doc_protocol::control::OpenVikingWorker;
use dev_doc_protocol::http::ErrorCode;
use dev_doc_protocol::openviking::{
    CheckId, MAX_EMBEDDING_DIMENSION, MAX_MODEL_NAME_BYTES, MAX_SECRET_BYTES,
    MAX_SERVICE_URL_BYTES, Management,
};
use reqwest::Client;
use serde_json::{Value, json};
use std::{
    future::Future,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
    sync::{Mutex, Semaphore, oneshot, watch},
    task::{JoinHandle, JoinSet},
    time::timeout,
};

type Result<T> = std::result::Result<T, ImportError>;
fn fail(code: Failure) -> ImportError {
    ImportError::Rejected(code)
}
const PYTHON_PATH_MAX_BYTES: usize = 4096;
const VERSION_OUTPUT_BYTES: usize = 256;
const VERSION_TIMEOUT: Duration = Duration::from_secs(3);
#[cfg(windows)]
const TERMINATION_TIMEOUT: Duration = Duration::from_secs(5);
const LOCAL_CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const READY_REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const READY_RESPONSE_MAX_BYTES: usize = 64 * 1024;
const LOOPBACK: &str = "127.0.0.1";
const MODEL_RESPONSE_MAX_BYTES: usize = 2 * 1024 * 1024;
const IMAGE: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlSgAAAAASUVORK5CYII=";

#[derive(Default)]
struct Snapshot {
    running: bool,
    starting: bool,
    version: Option<String>,
    python: String,
    error: Option<ErrorCode>,
}
struct Run {
    cancel: watch::Sender<bool>,
    task: JoinHandle<()>,
}

pub(crate) struct Managed {
    limits: OpenVikingWorker,
    root: PathBuf,
    snapshot: Arc<Mutex<Snapshot>>,
    run: Mutex<Option<Run>>,
    probes: Mutex<JoinSet<()>>,
    slots: Arc<Semaphore>,
    closed: AtomicBool,
    shutdown: watch::Sender<bool>,
}

impl Managed {
    /// `root` is the trusted profile-specific OpenViking directory, not a Python venv.
    pub(crate) fn new(root: PathBuf, limits: OpenVikingWorker) -> Arc<Self> {
        let (shutdown, _) = watch::channel(false);
        Arc::new(Self {
            root,
            snapshot: Arc::new(Mutex::new(Snapshot::default())),
            run: Mutex::new(None),
            probes: Mutex::new(JoinSet::new()),
            limits,
            slots: Arc::new(Semaphore::new(limits.probes)),
            closed: AtomicBool::new(false),
            shutdown,
        })
    }

    async fn value(&self) -> Value {
        let s = self.snapshot.lock().await;
        json!({"running":s.running,"starting":s.starting,"version":s.version,
            "pythonPath":s.python,"rootDir":self.root,"error":s.error})
    }

    /// Refresh installation metadata without ever probing an unspecified executable.
    /// Probe tasks remain owned even if the HTTP caller disconnects.
    pub(crate) async fn status(&self, python: &str) -> Result<Value> {
        if self.closed.load(Ordering::Acquire) {
            return Err(fail(Failure::Interrupted));
        }
        let active = {
            let s = self.snapshot.lock().await;
            s.starting || s.running
        };
        if active {
            return Ok(self.value().await);
        }
        validate_python(python, true)?;
        if python.is_empty() {
            let mut s = self.snapshot.lock().await;
            if !s.starting && !s.running {
                s.python.clear();
                s.version = None;
            }
            drop(s);
            return Ok(self.value().await);
        }
        let python = python.to_owned();
        let snapshot = self.snapshot.clone();
        let mut cancel = self.shutdown.subscribe();
        self.probe(async move {
            let version = detect_version(&python, &mut cancel).await;
            if matches!(
                version,
                Err(ImportError::Rejected(
                    Failure::StopFailed | Failure::Interrupted
                ))
            ) {
                return version.map(|_| Value::Null);
            }
            let mut s = snapshot.lock().await;
            if !s.starting && !s.running {
                s.python = python;
                // Unknown installation metadata is not a failed service launch.
                // Preserve a supervisor failure until the next explicit launch.
                s.version = version.ok();
            }
            Ok(Value::Null)
        })
        .await?;
        Ok(self.value().await)
    }

    /// Admit one owned supervisor; installation, launch and readiness happen asynchronously.
    /// A dropped caller does not cancel the accepted launch. Use `stop` to cancel it.
    pub(crate) async fn start(self: &Arc<Self>, config: Management) -> Result<Value> {
        validate(&config, true)?;
        let mut run = self
            .run
            .try_lock()
            .map_err(|source| Failure::Busy.with_source("start", source))?;
        if self.closed.load(Ordering::Acquire) {
            return Err(fail(Failure::Interrupted));
        }
        if let Some(existing) = run.as_mut() {
            if !existing.task.is_finished() {
                return Err(fail(Failure::Busy));
            }
            (&mut existing.task)
                .await
                .map_err(|source| Failure::ProcessFailed.with_source("start", source))?;
        }
        let (cancel, receiver) = watch::channel(false);
        {
            let mut s = self.snapshot.lock().await;
            *s = Snapshot {
                starting: true,
                python: config.python_path.clone(),
                ..Snapshot::default()
            };
        }
        // Capture the accepted response before the supervisor can publish a later state.
        let response = self.value().await;
        let root = self.root.clone();
        let snapshot = self.snapshot.clone();
        let limits = self.limits;
        let task = tokio::spawn(async move {
            let outcome = supervise(&root, &config, &snapshot, receiver, limits).await;
            let mut s = snapshot.lock().await;
            s.starting = false;
            s.running = false;
            s.error = match outcome {
                Ok(()) | Err(ImportError::Rejected(Failure::Interrupted)) => None,
                Err(ImportError::Rejected(code)) => Some(import_code(code)),
                Err(ref error) => {
                    super::diagnose("managed service", error);
                    Some(import_code(error.kind()))
                }
            };
        });
        *run = Some(Run { cancel, task });
        Ok(response)
    }

    /// Signal only this instance's child and await actual exit and reaping.
    /// The retained handle makes retry safe if the stop caller disconnects.
    pub(crate) async fn stop(&self) -> Result<Value> {
        let mut run = self.run.lock().await;
        if let Some(existing) = run.as_mut() {
            existing.cancel.send_replace(true);
            (&mut existing.task)
                .await
                .map_err(|source| Failure::StopFailed.with_source("stop", source))?;
        }
        *run = None;
        drop(run);
        if self.snapshot.lock().await.error == Some(ErrorCode::OvStopFailed) {
            return Err(fail(Failure::StopFailed));
        }
        Ok(self.value().await)
    }

    /// Three minimal, concurrent OpenAI-compatible requests, with one deadline per check.
    pub(crate) async fn doctor(&self, config: Management) -> Result<Value> {
        validate(&config, false)?;
        let deadline = Duration::from_millis(self.limits.model_check_ms);
        let mut cancel = self.shutdown.subscribe();
        self.probe(async move {
            let client = client()?;
            let work = async {
                let (embedding, text, vision) = tokio::join!(
                    model_check(&client, &config, deadline, CheckId::EmbeddingModel),
                    model_check(&client, &config, deadline, CheckId::TextModel),
                    model_check(&client, &config, deadline, CheckId::VisionModel),
                );
                let checks = [embedding, text, vision];
                Ok(json!({"ok":checks.iter().all(|c| c["ok"] == true), "checks":checks}))
            };
            tokio::select! {
                biased;
                _ = cancelled(&mut cancel) => Err(fail(Failure::Interrupted)),
                result = work => result,
            }
        })
        .await
    }

    /// Permanently stop admission, cancel probes and launch, and join all owned tasks.
    pub(crate) async fn close(&self) -> Result<Value> {
        self.closed.store(true, Ordering::Release);
        self.shutdown.send_replace(true);
        let stopped = self.stop().await;
        let mut probes = self.probes.lock().await;
        let mut failed = None;
        while let Some(result) = probes.join_next().await {
            if let Err(source) = result {
                failed = Some(Failure::ProcessFailed.with_source("join model probes", source));
            }
        }
        if let Some(error) = failed {
            return Err(error);
        }
        stopped
    }

    async fn probe<F>(&self, work: F) -> Result<Value>
    where
        F: Future<Output = Result<Value>> + Send + 'static,
    {
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|source| Failure::Busy.with_source("probe", source))?;
        let mut tasks = self
            .probes
            .try_lock()
            .map_err(|source| Failure::Busy.with_source("probe", source))?;
        if self.closed.load(Ordering::Acquire) {
            return Err(fail(Failure::Interrupted));
        }
        while let Some(result) = tasks.try_join_next() {
            result.map_err(|source| Failure::ProcessFailed.with_source("probe", source))?;
        }
        let (send, receive) = oneshot::channel();
        tasks.spawn(async move {
            let _permit = permit;
            let _ = send.send(work.await);
        });
        drop(tasks);
        receive
            .await
            .map_err(|source| Failure::ProcessFailed.with_source("probe", source))?
    }
}

async fn cancelled(cancel: &mut watch::Receiver<bool>) {
    if *cancel.borrow() {
        return;
    }
    let _ = cancel.changed().await;
}

fn client() -> Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(LOCAL_CONNECT_TIMEOUT)
        .no_proxy()
        .build()
        .map_err(|source| Failure::Unavailable.with_source("client", source))
}

fn validate_python(python: &str, allow_empty: bool) -> Result<()> {
    if (python.is_empty() && !allow_empty)
        || python.len() > PYTHON_PATH_MAX_BYTES
        || python.contains(['\0', '\r', '\n'])
        || (!python.is_empty()
            && !Path::new(python).is_absolute()
            && !python
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)))
        || matches!(python, "." | "..")
    {
        return Err(fail(Failure::PythonPathInvalid));
    }
    // Windows command scripts invoke a shell even when Command itself is shell-free.
    if Path::new(python).extension().is_some_and(|e| {
        let e = e.to_string_lossy();
        e.eq_ignore_ascii_case("bat") || e.eq_ignore_ascii_case("cmd")
    }) {
        return Err(fail(Failure::PythonPathInvalid));
    }
    Ok(())
}

fn valid_base(base: &str) -> bool {
    reqwest::Url::parse(base).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && base.len() <= MAX_SERVICE_URL_BYTES
    })
}

fn validate(config: &Management, launch: bool) -> Result<()> {
    if !matches!(config.mode.as_str(), "managed" | "remote") {
        return Err(fail(Failure::ConfigInvalid));
    }
    if launch {
        if config.mode != "managed" {
            return Err(fail(Failure::RemoteStartForbidden));
        }
        validate_python(&config.python_path, false)?;
        if config.port == 0 {
            return Err(fail(Failure::ConfigInvalid));
        }
    }
    if !matches!(config.vlm.source.as_str(), "custom" | "general") {
        return Err(fail(Failure::ConfigInvalid));
    }
    if launch && config.vlm.source != "custom" {
        return Err(fail(Failure::GeneralModelUnavailable));
    }
    if launch && (config.embedding.model.trim().is_empty() || config.vlm.model.trim().is_empty()) {
        return Err(fail(Failure::ModelConfigRequired));
    }
    if (launch && (!valid_base(&config.embedding.api_base) || !valid_base(&config.vlm.api_base)))
        || config.embedding.model.len() > MAX_MODEL_NAME_BYTES
        || config.vlm.model.len() > MAX_MODEL_NAME_BYTES
        || [&config.embedding.model, &config.vlm.model]
            .iter()
            .any(|model| model.bytes().any(|byte| byte < 0x20))
        || config
            .embedding
            .dimension
            .is_some_and(|d| d == 0 || d > MAX_EMBEDDING_DIMENSION)
        || [&config.embedding_api_key, &config.vlm_api_key]
            .iter()
            .any(|key| key.len() > MAX_SECRET_BYTES || key.contains(['\0', '\r', '\n']))
    {
        return Err(fail(Failure::ConfigInvalid));
    }
    Ok(())
}

fn python_command(python: &str) -> Command {
    let mut command = Command::new(python);
    command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    command
}

/// Read a bounded stdout pipe and always reap the metadata child, including cancellation.
async fn detect_version(python: &str, cancel: &mut watch::Receiver<bool>) -> Result<String> {
    if *cancel.borrow() {
        return Err(fail(Failure::Interrupted));
    }
    let mut child = python_command(python)
        .args([
            "-I",
            "-c",
            "import importlib.metadata; print(importlib.metadata.version('openviking'))",
        ])
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|source| Failure::PythonNotFound.with_source("detect_version", source))?;
    let output = child
        .stdout
        .take()
        .ok_or_else(|| fail(Failure::ProcessFailed))?;
    let work = async {
        let mut bytes = Vec::new();
        output
            .take((VERSION_OUTPUT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(|source| Failure::ProcessFailed.with_source("detect_version", source))?;
        if bytes.len() > VERSION_OUTPUT_BYTES {
            return Err(fail(Failure::VersionInvalid));
        }
        let status = child
            .wait()
            .await
            .map_err(|source| Failure::ProcessFailed.with_source("detect_version", source))?;
        if !status.success() {
            return Err(fail(Failure::NotInstalled));
        }
        let version = std::str::from_utf8(&bytes)
            .map_err(|source| Failure::VersionInvalid.with_source("detect_version", source))?
            .trim();
        if version.is_empty()
            || !version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".+!-_".contains(&c))
        {
            return Err(fail(Failure::VersionInvalid));
        }
        Ok(version.to_owned())
    };
    let result = tokio::select! {
        biased;
        _ = cancelled(cancel) => Err(fail(Failure::Interrupted)),
        result = timeout(VERSION_TIMEOUT, work) => match result {
            Ok(result) => result,
            Err(_) => Err(fail(Failure::ProcessTimeout)),
        },
    };
    if child
        .try_wait()
        .map_err(|source| Failure::ProcessFailed.with_source("detect_version", source))?
        .is_none()
    {
        cleanup(&mut child).await?;
    }
    result
}

async fn cleanup(child: &mut Child) -> Result<()> {
    if child
        .try_wait()
        .map_err(|source| Failure::StopFailed.with_source("cleanup", source))?
        .is_none()
    {
        #[cfg(windows)]
        terminate_tree(child).await?;
        #[cfg(not(windows))]
        child
            .start_kill()
            .map_err(|source| Failure::StopFailed.with_source("cleanup", source))?;
    }
    // Do not report cleanup success on a timeout. The child remains owned until reaped.
    child
        .wait()
        .await
        .map_err(|source| Failure::StopFailed.with_source("cleanup", source))?;
    Ok(())
}

#[cfg(windows)]
async fn terminate_tree(child: &mut Child) -> Result<()> {
    // Never resolve a PID by port or name. Only the retained, still-live Child grants authority.
    let pid = child.id().ok_or_else(|| fail(Failure::StopFailed))?;
    let system = std::env::var_os("SystemRoot").ok_or_else(|| fail(Failure::StopFailed))?;
    let mut taskkill = Command::new(PathBuf::from(system).join("System32/taskkill.exe"));
    taskkill
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(0x0800_0000)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut killer = taskkill
        .spawn()
        .map_err(|source| Failure::StopFailed.with_source("terminate_tree", source))?;
    let result = timeout(TERMINATION_TIMEOUT, killer.wait()).await;
    match result {
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(Ok(_))
            if child
                .try_wait()
                .map_err(|source| Failure::StopFailed.with_source("terminate_tree", source))?
                .is_some() =>
        {
            Ok(())
        }
        Ok(_) => Err(fail(Failure::StopFailed)),
        Err(_) => {
            killer
                .start_kill()
                .map_err(|source| Failure::StopFailed.with_source("terminate_tree", source))?;
            killer
                .wait()
                .await
                .map_err(|source| Failure::StopFailed.with_source("terminate_tree", source))?;
            Err(fail(Failure::StopFailed))
        }
    }
}

async fn prepare(root: &Path, config: &Management) -> Result<PathBuf> {
    if !root.is_absolute() {
        return Err(fail(Failure::ConfigPathInvalid));
    }
    tokio::fs::create_dir_all(root)
        .await
        .map_err(|source| Failure::ConfigWriteFailed.with_source("prepare", source))?;
    for path in [
        root.to_path_buf(),
        root.join("data"),
        root.join("data/vectordb"),
        root.join("ov.conf"),
    ] {
        match tokio::fs::symlink_metadata(&path).await {
            Ok(meta) => {
                let linked = meta.file_type().is_symlink();
                #[cfg(windows)]
                let linked = {
                    use std::os::windows::fs::MetadataExt;
                    linked || meta.file_attributes() & 0x400 != 0
                };
                if linked {
                    return Err(fail(Failure::ConfigPathInvalid));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(fail(Failure::ConfigWriteFailed)),
        }
    }
    let data = root.join("data");
    tokio::fs::create_dir_all(&data)
        .await
        .map_err(|source| Failure::ConfigWriteFailed.with_source("prepare", source))?;
    // A saved OpenViking file may contain settings edited outside DevDoc.
    // Bind the process-local proxy through the environment without rewriting that file.
    let path = root.join("ov.conf");
    if tokio::fs::try_exists(&path)
        .await
        .map_err(|source| Failure::ConfigPathInvalid.with_source("prepare", source))?
    {
        return Ok(path);
    }
    let mut dense = json!({"provider":"openai", "model":config.embedding.model,
        "api_base":config.embedding.api_base, "api_key":"${DEVDOC_OV_EMBEDDING_KEY}"});
    if let Some(dimension) = config.embedding.dimension {
        dense["dimension"] = json!(dimension);
    }
    let document = json!({
        "storage":{"workspace":data,"agfs":{"backend":"local"},
            "vectordb":{"backend":"local","path":data.join("vectordb")}},
        "embedding":{"dense":dense},
        "vlm":{"provider":"openai","model":config.vlm.model,"api_base":config.vlm.api_base,
            "api_key":"${DEVDOC_OV_VLM_KEY}"},
        "server":{"host":LOOPBACK,"port":config.port,"auth_mode":"dev"},
    });
    tokio::fs::write(
        &path,
        serde_json::to_vec_pretty(&document)
            .map_err(|source| Failure::ConfigInvalid.with_source("prepare", source))?,
    )
    .await
    .map_err(|source| Failure::ConfigWriteFailed.with_source("prepare", source))?;
    Ok(path)
}

async fn supervise(
    root: &Path,
    config: &Management,
    snapshot: &Mutex<Snapshot>,
    mut cancel: watch::Receiver<bool>,
    limits: OpenVikingWorker,
) -> Result<()> {
    let preparation = async {
        let version = detect_version(&config.python_path, &mut cancel).await?;
        snapshot.lock().await.version = Some(version);
        prepare(root, config).await
    };
    // Metadata is separately cancellation-safe; file writes finish before the next check.
    let path = preparation.await?;
    if *cancel.borrow() {
        return Err(fail(Failure::Interrupted));
    }
    let port = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, config.port))
        .await
        .map_err(|source| Failure::PortInUse.with_source("supervise", source))?;
    let client = client()?;
    let mut command = python_command(&config.python_path);
    command
        .args(["-I", "-m", "openviking_cli.server_bootstrap", "--config"])
        .arg(path)
        .args(["--host", LOOPBACK, "--port"])
        .arg(config.port.to_string())
        .current_dir(root)
        .env("DEVDOC_OV_EMBEDDING_KEY", &config.embedding_api_key)
        .env("DEVDOC_OV_MODEL", &config.vlm.model)
        .env("DEVDOC_OV_BASE", &config.vlm.api_base)
        .env("DEVDOC_OV_VLM_KEY", &config.vlm_api_key);
    // Bootstrap cannot inherit a listening socket. Never connect to or adopt an occupied port.
    drop(port);
    let mut child = command
        .spawn()
        .map_err(|source| Failure::ProcessFailed.with_source("supervise", source))?;
    let readiness = async {
        loop {
            let ready = http_json(
                client
                    .get(format!("http://{LOOPBACK}:{}/ready", config.port))
                    .timeout(READY_REQUEST_TIMEOUT),
                READY_RESPONSE_MAX_BYTES,
            )
            .await;
            if ready.is_ok_and(|v| v["status"] == "ready") {
                return;
            }
            tokio::time::sleep(Duration::from_millis(limits.ready_poll_ms)).await;
        }
    };
    let outcome = tokio::select! {
        biased;
        _ = cancelled(&mut cancel) => Err(fail(Failure::Interrupted)),
        _ = child.wait() => Err(fail(Failure::ProcessExited)),
        ready = timeout(Duration::from_millis(limits.ready_timeout_ms), readiness) => {
            ready.map_err(|source| Failure::StartTimeout.with_source("supervise",source))
        }
    };
    if let Err(error) = outcome {
        cleanup(&mut child).await?;
        return Err(error);
    }
    // A ready response never grants ownership of a process: only the retained child does.
    if child
        .try_wait()
        .map_err(|source| Failure::ProcessFailed.with_source("supervise", source))?
        .is_some()
    {
        return Err(fail(Failure::ProcessExited));
    }
    {
        let mut s = snapshot.lock().await;
        s.starting = false;
        s.running = true;
    }
    let outcome = tokio::select! {
        biased;
        _ = cancelled(&mut cancel) => Ok(()),
        _ = child.wait() => Err(fail(Failure::ProcessExited)),
    };
    cleanup(&mut child).await?;
    outcome
}

async fn http_json(request: reqwest::RequestBuilder, limit: usize) -> Result<Value> {
    let mut response = request.send().await.map_err(|e| {
        (if e.is_timeout() {
            Failure::ModelTimeout
        } else {
            Failure::ModelNetworkFailed
        })
        .with_source("send model request", e)
    })?;
    if !response.status().is_success() {
        return Err(fail(Failure::ModelHttpFailed));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|source| Failure::ModelNetworkFailed.with_source("http_json", source))?
    {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err(fail(Failure::ModelResponseTooLarge));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes)
        .map_err(|source| Failure::ModelResponseInvalid.with_source("http_json", source))
}

async fn model_check(
    client: &Client,
    config: &Management,
    deadline: Duration,
    id: CheckId,
) -> Value {
    let embedding = id == CheckId::EmbeddingModel;
    let (model, base, key) = if embedding {
        (
            &config.embedding.model,
            &config.embedding.api_base,
            &config.embedding_api_key,
        )
    } else {
        (&config.vlm.model, &config.vlm.api_base, &config.vlm_api_key)
    };
    if model.trim().is_empty() || base.is_empty() || (!embedding && config.vlm.source != "custom") {
        return json!({"id":id,"model":model,"ok":false,"code":ErrorCode::OvModelConfigRequired});
    }
    if !valid_base(base) {
        return json!({"id":id,"model":model,"ok":false,"code":ErrorCode::OvConfigInvalid});
    }
    let body = match id {
        CheckId::EmbeddingModel => json!({"model":model,"input":"OpenViking connectivity check"}),
        CheckId::VisionModel => json!({"model":model,"messages":[{"role":"user","content":[
            {"type":"image_url","image_url":{"url":format!("data:image/png;base64,{IMAGE}")}},
            {"type":"text","text":"Describe this image briefly."}]}],"max_tokens":32,"stream":false}),
        CheckId::TextModel => {
            json!({"model":model,"messages":[{"role":"user","content":"Reply with OK only."}],"max_tokens":16,"stream":false})
        }
    };
    let work = async {
        let path = if embedding {
            "/embeddings"
        } else {
            "/chat/completions"
        };
        let mut request = client
            .post(format!("{}{path}", base.trim_end_matches('/')))
            .timeout(deadline)
            .json(&body);
        if !key.is_empty() {
            request = request.bearer_auth(key);
        }
        let payload = http_json(request, MODEL_RESPONSE_MAX_BYTES).await?;
        if embedding {
            let vector = payload["data"][0]["embedding"]
                .as_array()
                .filter(|v| {
                    !v.is_empty() && v.iter().all(|n| n.as_f64().is_some_and(f64::is_finite))
                })
                .ok_or_else(|| fail(Failure::ModelResponseInvalid))?;
            if config
                .embedding
                .dimension
                .is_some_and(|d| usize::try_from(d).ok() != Some(vector.len()))
            {
                return Err(fail(Failure::EmbeddingDimensionMismatch));
            }
        } else {
            let content = &payload["choices"][0]["message"]["content"];
            let valid = content.as_str().is_some_and(|s| !s.trim().is_empty())
                || content.as_array().is_some_and(|parts| {
                    parts.iter().any(|part| {
                        part["type"] == "text"
                            && part["text"].as_str().is_some_and(|s| !s.trim().is_empty())
                    })
                });
            if !valid {
                return Err(fail(Failure::ModelResponseInvalid));
            }
        }
        Ok(())
    };
    let result = timeout(deadline, work).await;
    match result {
        Ok(Ok(())) => json!({"id":id,"model":model,"ok":true}),
        Ok(Err(error)) => {
            super::diagnose("model check", &error);
            json!({"id":id,"model":model,"ok":false,"code":import_code(error.kind())})
        }
        Err(_) => json!({"id":id,"model":model,"ok":false,"code":ErrorCode::OvModelTimeout}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;
    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    type TestResult = std::result::Result<(), Box<dyn std::error::Error>>;

    include!("../../../../tests/support/defaults.rs");

    fn limits() -> std::result::Result<OpenVikingWorker, serde_json::Error> {
        let sample: Value = packaged_defaults()?;
        serde_json::from_value(sample["openVikingWorker"].clone())
    }

    fn settings(python: &Path, port: u16) -> std::result::Result<Management, serde_json::Error> {
        serde_json::from_value(json!({
            "mode":"managed","pythonPath":python,"port":port,
            "embedding":{"model":"embedding","apiBase":"http://127.0.0.1:1/v1","dimension":2},
            "vlm":{"source":"custom","model":"vision","apiBase":"http://127.0.0.1:1/v1"},
            "embeddingApiKey":"test-embedding-secret","vlmApiKey":"test-vlm-secret"
        }))
    }

    #[test]
    fn shared_model_name_byte_boundaries() -> TestResult {
        let cases: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/model-name-limits.json"
        ))?;
        for case in cases.as_array().ok_or("samples must be an array")? {
            let mut config = settings(Path::new("python"), 1933)?;
            config.embedding.model = case["unit"]
                .as_str()
                .ok_or("unit")?
                .repeat(usize::try_from(case["count"].as_u64().ok_or("count")?)?);
            assert_eq!(
                validate(&config, false).is_ok(),
                case["accepted"].as_bool().ok_or("accepted")?,
                "{}",
                case["label"]
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn network_and_decode_sources_are_preserved_and_safely_reported() -> TestResult {
        use std::error::Error;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        drop(listener);
        let client = Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        let error = http_json(
            client.get(format!("http://{address}/fake-secret-url")),
            1024,
        )
        .await
        .err()
        .ok_or("expected connection failure")?;
        assert!(
            error
                .source()
                .is_some_and(|source| source.is::<reqwest::Error>())
        );
        let report = super::super::diagnostic("doctor", &error);
        assert!(report.contains("network-connect"), "{report}");
        assert!(!report.contains("fake-secret"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await?;
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                if request.len() >= 4096 {
                    return Err(std::io::Error::other("test header limit"));
                }
                request.push(socket.read_u8().await?);
            }
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nnot-a-json",
                )
                .await?;
            std::io::Result::Ok(())
        });
        let error = http_json(client.get(format!("http://{address}/")), 1024)
            .await
            .err()
            .ok_or("expected decode failure")?;
        server.await??;
        assert!(
            error
                .source()
                .is_some_and(|source| source.is::<serde_json::Error>())
        );
        assert!(super::super::diagnostic("doctor", &error).contains("cause=json"));
        let task = tokio::spawn(std::future::pending::<()>());
        task.abort();
        let source = task.await.err().ok_or("expected cancelled task")?;
        let error = Failure::TaskFailed.with_source("join test probe", source);
        assert!(
            error
                .source()
                .is_some_and(|source| source.is::<tokio::task::JoinError>())
        );
        assert!(super::super::diagnostic("doctor", &error).contains("cause=task"));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await?;
            std::future::pending::<std::io::Result<()>>().await
        });
        let error = http_json(
            client
                .get(format!("http://{address}/"))
                .timeout(Duration::from_millis(50)),
            1024,
        )
        .await
        .err()
        .ok_or("expected timeout")?;
        assert_eq!(error.code(), "OV_MODEL_TIMEOUT");
        assert!(super::super::diagnostic("doctor", &error).contains("network-timeout"));
        server.abort();
        let _ = server.await;
        Ok(())
    }

    async fn available_port() -> io::Result<u16> {
        Ok(tokio::net::TcpListener::bind("127.0.0.1:0")
            .await?
            .local_addr()?
            .port())
    }

    // A self-contained executable implements Python's two command shapes. No installed
    // interpreter, OpenViking package, user service or model endpoint is used by this fixture.
    const FAKE: &str = r##"
use std::{io::{Read, Write}, net::TcpListener, process::{Command, Stdio}};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "-c") {
        let executable = std::env::current_exe()?;
        if executable.file_stem().is_some_and(|s| s == "slow-python") {
            let listener = TcpListener::bind("127.0.0.1:0")?;
            std::fs::write(executable.with_extension("port"), listener.local_addr()?.port().to_string())?;
            loop { let _ = listener.accept()?; }
        }
        println!("0.5.5.fake");
        return Ok(());
    }
    if args.iter().any(|a| a == "--descendant") {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        std::fs::write("descendant.port", listener.local_addr()?.port().to_string())?;
        loop { let _ = listener.accept()?; }
    }
    let port = args.windows(2).find(|a| a[0] == "--port")
        .and_then(|a| a.get(1)).ok_or("missing port")?;
    let listener = TcpListener::bind(format!("127.0.0.1:{port}"))?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        Command::new(std::env::current_exe()?).arg("--descendant")
            .creation_flags(0x08000000).stdin(Stdio::null()).stdout(Stdio::null())
            .stderr(Stdio::null()).spawn()?;
    }
    #[cfg(not(windows))]
    let _ = (Command::new("unused"), Stdio::null());
    for incoming in listener.incoming() {
        let mut socket = incoming?;
        socket.set_read_timeout(Some(std::time::Duration::from_secs(2)))?;
        let mut bytes = [0_u8; 4096];
        let _ = socket.read(&mut bytes)?;
        #[cfg(windows)]
        while !std::path::Path::new("descendant.port").exists() {
            std::thread::yield_now();
        }
        let body = r#"{"status":"ready"}"#;
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body)?;
    }
    Ok(())
}
"##;

    async fn fake_python(
        directory: &Path,
    ) -> std::result::Result<PathBuf, Box<dyn std::error::Error>> {
        let source = directory.join("fake.rs");
        let executable = directory.join(if cfg!(windows) {
            "fake-python.exe"
        } else {
            "fake-python"
        });
        tokio::fs::write(&source, FAKE).await?;
        let mut compiler = python_command("rustc");
        compiler
            .arg("--edition=2024")
            .arg("--crate-name=fake_python")
            .arg(&source)
            .arg("-o")
            .arg(&executable)
            .stderr(Stdio::inherit());
        let mut child = compiler.spawn()?;
        let status = timeout(Duration::from_secs(30), child.wait()).await??;
        if !status.success() {
            return Err(io::Error::other("fake executable compilation failed").into());
        }
        Ok(executable)
    }

    async fn await_state(
        managed: &Managed,
        running: bool,
    ) -> std::result::Result<Value, Box<dyn std::error::Error>> {
        Ok(timeout(Duration::from_secs(10), async {
            loop {
                let value = managed.value().await;
                if value["starting"] == false
                    && (value["running"] == running || !value["error"].is_null())
                {
                    return value;
                }
                tokio::task::yield_now().await;
            }
        })
        .await?)
    }

    #[tokio::test]
    async fn fake_managed_lifecycle_and_occupied_port() -> TestResult {
        let directory = TempDir::new()?;
        let executable = fake_python(directory.path()).await?;
        let root = directory.path().join("profile/openviking");
        let managed = Managed::new(root.clone(), limits()?);
        let scenario = async {
            let unknown = managed.status("").await?;
            assert_eq!(unknown.as_object().map(|o| o.len()), Some(6));
            assert_eq!(unknown["version"], Value::Null);
            assert_eq!(
                managed.status(&executable.to_string_lossy()).await?["version"],
                "0.5.5.fake"
            );
            let config = settings(&executable, available_port().await?)?;
            assert_eq!(managed.start(config.clone()).await?["starting"], true);
            let running = await_state(&managed, true).await?;
            assert_eq!(running["running"], true);
            assert_eq!(running["error"], Value::Null);
            let conf = tokio::fs::read_to_string(root.join("ov.conf")).await?;
            assert!(!conf.contains("test-embedding-secret"));
            assert!(!conf.contains("test-vlm-secret"));
            assert!(conf.contains("${DEVDOC_OV_EMBEDDING_KEY}"));
            #[cfg(windows)]
            let descendant_port: u16 = tokio::fs::read_to_string(root.join("descendant.port"))
                .await?
                .parse()?;
            #[cfg(windows)]
            assert!(
                tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, descendant_port))
                    .await
                    .is_err()
            );
            assert_eq!(managed.stop().await?["running"], false);
            managed.start(config.clone()).await?;
            assert_eq!(managed.stop().await?["starting"], false);
            let _released =
                tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, config.port)).await?;
            #[cfg(windows)]
            let _descendant_released =
                tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, descendant_port))
                    .await?;
            let occupied = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let mut blocked = config.clone();
            blocked.port = occupied.local_addr()?.port();
            managed.start(blocked).await?;
            assert_eq!(
                await_state(&managed, false).await?["error"],
                "OV_PORT_IN_USE"
            );
            managed.stop().await?;
            assert!(
                tokio::net::TcpStream::connect(occupied.local_addr()?)
                    .await
                    .is_ok()
            );
            let mut restarted = config;
            restarted.port = available_port().await?;
            managed.start(restarted).await?;
            assert_eq!(await_state(&managed, true).await?["running"], true);
            managed.close().await?;
            assert!(matches!(
                managed.start(settings(&executable, 1933)?).await,
                Err(ImportError::Rejected(Failure::Interrupted))
            ));
            let slow = directory.path().join(if cfg!(windows) {
                "slow-python.exe"
            } else {
                "slow-python"
            });
            tokio::fs::copy(&executable, &slow).await?;
            let probe = Managed::new(directory.path().join("probe"), limits()?);
            let value = probe.status(&slow.to_string_lossy()).await?;
            assert_eq!(value["version"], Value::Null);
            let probe_port: u16 = tokio::fs::read_to_string(slow.with_extension("port"))
                .await?
                .parse()?;
            let _metadata_reaped =
                tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, probe_port)).await?;
            probe.close().await?;
            Ok::<(), Box<dyn std::error::Error>>(())
        }
        .await;
        // Ensure even a failed Result path releases the fixture before deleting its directory.
        let cleanup = managed.close().await;
        scenario?;
        cleanup?;
        Ok(())
    }

    #[tokio::test]
    async fn doctor_checks_embedding_when_vlm_missing_and_hides_upstream_errors() -> TestResult {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}/v1", server.local_addr()?);
        let task = tokio::spawn(async move {
            for body in [
                "{\"data\":[{\"embedding\":[0.25,0.5]}]}",
                "{\"error\":{\"code\":\"SECRET_UPSTREAM_ERROR\"}}",
                "{\"data\":[{\"embedding\":[0.25]}]}",
            ] {
                let (mut socket, _) = server.accept().await?;
                let mut bytes = [0_u8; 8192];
                let _ = socket.read(&mut bytes).await?;
                let status = if body.contains("error") {
                    "401 Unauthorized"
                } else {
                    "200 OK"
                };
                socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await?;
            }
            Ok::<(), io::Error>(())
        });
        let root = TempDir::new()?;
        let managed = Managed::new(root.path().join("openviking"), limits()?);
        let mut config = settings(Path::new("python"), 1933)?;
        config.embedding.api_base = base;
        config.vlm.model.clear();
        config.vlm.api_base.clear();
        let first = managed.doctor(config.clone()).await?;
        assert_eq!(first["checks"][0]["ok"], true);
        assert_eq!(first["checks"][1]["code"], "OV_MODEL_CONFIG_REQUIRED");
        assert_eq!(first["checks"][2]["code"], "OV_MODEL_CONFIG_REQUIRED");
        assert_eq!(first["ok"], false);
        let second = managed.doctor(config.clone()).await?;
        assert_eq!(second["checks"][0]["code"], "OV_MODEL_HTTP_FAILED");
        assert!(!second.to_string().contains("SECRET_UPSTREAM_ERROR"));
        let third = managed.doctor(config).await?;
        assert_eq!(
            third["checks"][0]["code"],
            "OV_EMBEDDING_DIMENSION_MISMATCH"
        );
        timeout(Duration::from_secs(3), task).await???;
        managed.close().await?;
        Ok(())
    }

    #[test]
    fn executable_and_model_validation() -> TestResult {
        assert!(validate_python("python", false).is_ok());
        assert!(validate_python("python3.12", false).is_ok());
        for invalid in [
            "python.cmd",
            "python.BAT",
            "python -c bad",
            "../python",
            "..",
        ] {
            assert!(validate_python(invalid, false).is_err());
        }
        let mut config = settings(Path::new("python"), 1933)?;
        config.vlm.model.clear();
        assert!(validate(&config, false).is_ok());
        assert!(matches!(
            validate(&config, true),
            Err(ImportError::Rejected(Failure::ModelConfigRequired))
        ));
        Ok(())
    }
}
