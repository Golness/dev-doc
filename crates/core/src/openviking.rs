//! Local input snapshots and receipts for overwriting current remote documents.
use crate::adapters::imports::{self, ImportStore};
use crate::jobs::{ImportPhase, JobStatus};
use crate::{
    adapters::{filesystem, git::Git},
    branch::{branch_identity, segment},
    documents::FileSelection,
    workspace::{WorkspaceError, Workspaces},
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// Hash exact UTF-8 bytes without newline or encoding normalization.
pub fn digest(value: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(value.as_ref()))
}

mod failure;
pub mod standards;
pub use failure::Failure;
#[derive(thiserror::Error)]
pub enum ImportError {
    #[error("{0}")]
    Rejected(Failure),
    #[error(transparent)]
    Workspace(#[from] WorkspaceError),
    #[error("{}", Failure::Storage)]
    Storage(#[from] rusqlite::Error),
    #[error("{kind}: {operation}")]
    External {
        kind: Failure,
        operation: &'static str,
        #[source]
        source: Box<dyn std::error::Error + Send + Sync>,
    },
    #[error("{}: {operation}", Failure::Storage)]
    Execution {
        operation: &'static str,
        #[source]
        source: Box<dyn std::error::Error + Send + Sync>,
    },
}
impl std::fmt::Debug for ImportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImportError")
            .field("code", &self.code())
            .finish_non_exhaustive()
    }
}
impl ImportError {
    pub fn code(&self) -> &'static str {
        self.kind().code()
    }

    pub fn kind(&self) -> Failure {
        match self {
            Self::Rejected(kind) | Self::External { kind, .. } => *kind,
            Self::Storage(_) | Self::Execution { .. } => Failure::Storage,
            Self::Workspace(WorkspaceError::FileChanged) => Failure::FileChanged,
            Self::Workspace(WorkspaceError::GitChanged) => Failure::GitChanged,
            Self::Workspace(WorkspaceError::FileTooLarge) => Failure::FileTooLarge,
            Self::Workspace(WorkspaceError::InvalidPath | WorkspaceError::OutsideWorkspace) => {
                Failure::InvalidPath
            }
            Self::Workspace(_) => Failure::SourceUnavailable,
        }
    }
}

/// A Host-authorized workspace and a file relative to its saved document directory.
pub struct Source {
    pub workspace_id: String,
    pub workspace_name: String,
    pub workspace: PathBuf,
    pub project_path: String,
    pub directory: String,
    pub path: String,
}
impl Source {
    /// Resolve only the Host-authorized file beneath the fixed publication namespace.
    /// # Errors
    /// Returns workspace, file or dated-branch validation failures.
    pub fn remote_uri(&self, database: &mut Imports, root: &str) -> Result<String, ImportError> {
        self.read(database)?;
        Ok(format!("{root}/current/projects/{}", self.destination()?))
    }

    fn destination(&self) -> Result<String, ImportError> {
        segment(&self.workspace_name)?;
        if self.workspace_name.contains(['%', '#']) {
            return Err(ImportError::Rejected(Failure::DestinationInvalid));
        }
        let root = filesystem::workspace_root(&self.workspace)?;
        let branch = Git {
            cancelled: &|| false,
        }
        .current_branch(&root)?;
        let identity = branch
            .as_deref()
            .and_then(branch_identity)
            .ok_or(ImportError::Rejected(Failure::BranchDateRequired))?;
        let directory = filesystem::relative_path(&self.directory)?;
        let name = directory
            .rsplit('/')
            .next()
            .ok_or(ImportError::Rejected(Failure::DestinationInvalid))?;
        let title = branch_identity(name).map_or_else(|| name.to_owned(), |value| value.title);
        segment(&title)?;
        let path = filesystem::relative_path(&self.path)?;
        if title.contains(['%', '#']) || path.contains(['%', '#']) {
            return Err(ImportError::Rejected(Failure::DestinationInvalid));
        }
        Ok(format!(
            "{}/{}/{title}/{path}",
            self.workspace_name, identity.date
        ))
    }

    fn key(&self) -> String {
        digest(format!(
            "{}\0{}\0{}\0{}\0{}",
            self.workspace_id,
            self.workspace.display(),
            self.project_path,
            self.directory,
            self.path
        ))
    }
    /// Revalidate workspace settings and the regular-file boundary before freezing input.
    /// # Errors
    /// Returns workspace/path conflicts, unsupported files, size limits or storage failures.
    pub fn read(&self, database: &mut Imports) -> Result<String, ImportError> {
        Ok(database.workspaces.read_file(
            &self.workspace_id,
            &self.workspace,
            FileSelection {
                project_path: &self.project_path,
                directory: &self.directory,
                path: &self.path,
            },
        )?)
    }
}

/// Durable receipt for one immutable source/target/content version; attempt fences retries.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRecord {
    pub id: String,
    pub path: String,
    pub hash: String,
    pub state: JobStatus,
    pub phase: ImportPhase,
    pub original_uri: String,
    pub indexed_uri: String,
    pub error: Option<String>,
    pub attempt: i64,
    pub updated_at: i64,
}
/// Accepted snapshot. Only execute=true grants the caller a new execution attempt.
pub struct Prepared {
    pub record: ImportRecord,
    pub text: String,
    pub execute: bool,
}

/// A write is authorized only against the observed version. An acknowledged write
/// resumes verification and optional index observation without sending content again.
pub enum Publication {
    Write,
    Verify(Option<String>),
}

/// Runtime-owned synchronous use cases; open and call only on the bounded storage owner.
pub struct Imports {
    storage: ImportStore,
    workspaces: Workspaces,
}
impl Imports {
    /// Open settings and receipt storage before admission on their owning thread.
    /// # Errors
    /// Returns initialization or schema failures; no task is accepted before this succeeds.
    pub fn open(path: &Path) -> Result<Self, ImportError> {
        Ok(Self {
            storage: ImportStore::open(path)?,
            workspaces: Workspaces::open(path)?,
        })
    }
}
pub(crate) struct NewImport {
    pub id: String,
    pub key: String,
    pub target: String,
    pub hash: String,
    pub text: String,
    pub indexed_uri: String,
    pub path: String,
}
/// Recover lost executions before accepting requests. State and events commit atomically.
/// # Errors
/// Returns storage errors without a partially committed recovery.
pub fn recover(database: &mut Imports) -> Result<(), ImportError> {
    imports::recover(&mut database.storage)
}
/// Reauthorize current source content before reading its receipt; errors are not empty states.
/// # Errors
/// Returns source authorization/read failures, invalid persisted states or storage failures.
pub fn status(
    database: &mut Imports,
    source: &Source,
    target: &str,
) -> Result<Option<ImportRecord>, ImportError> {
    let hash = digest(source.read(database)?);
    let key = digest(format!("{}\0{}", source.key(), source.destination()?));
    imports::status(&mut database.storage, &key, &hash, target)
}
/// Validate the complete source and destination before the atomic acceptance transaction.
/// A prior failed execution receives a new attempt; stale text cannot publish.
/// # Errors
/// Returns changed input, invalid destinations, busy publication, exhausted attempts or storage errors.
pub fn prepare(
    database: &mut Imports,
    source: &Source,
    target: &str,
    root: &str,
    expected: &str,
) -> Result<Prepared, ImportError> {
    prepare_version(database, source, target, root, expected, None)
}

/// Reopen only the exact successful receipt whose remote file was observed missing.
/// # Errors
/// Rejects stale source, changed destination or superseded receipt. Creation must use if_absent.
pub fn restore_missing(
    database: &mut Imports,
    source: &Source,
    target: &str,
    root: &str,
    previous: &Prepared,
) -> Result<Prepared, ImportError> {
    prepare_version(
        database,
        source,
        target,
        root,
        &previous.text,
        Some(&previous.record),
    )
}

fn prepare_version(
    database: &mut Imports,
    source: &Source,
    target: &str,
    root: &str,
    expected: &str,
    missing: Option<&ImportRecord>,
) -> Result<Prepared, ImportError> {
    let text = source.read(database)?;
    if text != expected {
        return Err(ImportError::Rejected(Failure::FileChanged));
    }
    let hash = digest(&text);
    let destination = source.destination()?;
    let key = digest(format!("{}\0{destination}", source.key()));
    let indexed_uri = format!("{root}/current/projects/{destination}");
    let id = digest(format!("{key}\0{target}\0{hash}\0projects-v2"));
    let path = format!(
        "{}/{}/{}",
        source.project_path, source.directory, source.path
    );
    imports::prepare(
        &mut database.storage,
        NewImport {
            id,
            key,
            target: target.into(),
            hash,
            text,
            indexed_uri,
            path,
        },
        missing,
    )
}

/// Freeze the precondition before any remote write or reuse a matching acknowledgement.
/// # Errors
/// Rejects stale attempts, ambiguous writes, remote changes and storage failures.
pub fn publication(
    database: &mut Imports,
    record: &ImportRecord,
    current: Option<&str>,
) -> Result<Publication, ImportError> {
    imports::publication(&mut database.storage, record, current)
}

/// Persist the upstream receipt before verification. None means synchronous completion.
/// # Errors
/// A failed or stale commit leaves the prior intent pending for reconciliation.
pub fn acknowledge(
    database: &mut Imports,
    record: &ImportRecord,
    task: Option<&str>,
) -> Result<(), ImportError> {
    imports::acknowledge(&mut database.storage, record, task)
}
/// Reject removal while a current publication owns the destination.
/// # Errors
/// Returns busy or storage failures; this check does not itself remove the remote file.
pub fn ensure_removable(
    database: &mut Imports,
    target: &str,
    uri: &str,
) -> Result<(), ImportError> {
    imports::ensure_removable(&mut database.storage, target, uri)
}
/// Record confirmed remote absence, retaining local receipts and audit events.
/// # Errors
/// Returns transaction failures; local receipt changes and events commit together.
pub fn removed(database: &mut Imports, target: &str, uri: &str) -> Result<(), ImportError> {
    imports::removed(&mut database.storage, target, uri)
}
/// Commit a validated transition with its event, checking current state and attempt in one transaction.
/// # Errors
/// Returns invalid transitions, stale execution attempts or storage failures without partial state.
pub fn progress(
    database: &mut Imports,
    id: &str,
    attempt: i64,
    state: JobStatus,
    phase: ImportPhase,
    error: Option<&str>,
) -> Result<(), ImportError> {
    imports::progress(&mut database.storage, id, attempt, state, phase, error)
}
