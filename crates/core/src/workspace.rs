//! Durable workspace settings and database-free location snapshots.

use crate::adapters::{filesystem, sqlite::Settings};
use std::path::{Path, PathBuf};

pub(crate) const DEFAULT_PROJECT_PATH: &str = "docs";

/// An existing directory relative to the configured document root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentDirectory {
    pub name: String,
    /// Slash-separated path relative to WorkspaceSnapshot.project_path.
    pub path: String,
}

/// A read snapshot; a missing document root is an explicit empty state.
#[derive(Debug)]
pub struct WorkspaceSnapshot {
    /// Saved path relative to the registered workspace, defaulting to docs.
    pub project_path: String,
    /// False means the document root is missing; inspection does not create it.
    pub exists: bool,
    pub directories: Vec<DocumentDirectory>,
}

/// Failures mapped by the transport to stable public errors.
#[derive(Debug, thiserror::Error)]
pub enum WorkspaceError {
    #[error("unsupported or invalid raster image")]
    ImageInvalid,
    #[error("image exceeds 8 MB")]
    ImageTooLarge,
    #[error("stored image does not match its content identity")]
    ImageConflict,
    #[error("image write could not be confirmed; retain the attachment for inspection")]
    ImageSaveUnconfirmed,
    #[error("a previous save left a recovery file; compare it with the document before saving")]
    FileRecoveryRequired,
    #[error("operation cancelled before completion")]
    Cancelled,
    #[error("file discovery budget exceeded")]
    FileBudgetExceeded,
    #[error("file is too large to preview")]
    FileTooLarge,
    #[error("file is not supported UTF-8 text")]
    UnsupportedFile,
    #[error("invalid requirement rule file")]
    InvalidRuleFile,
    #[error("file changed during read")]
    FileChanged,
    #[error("file save could not be confirmed; reload before retrying")]
    FileSaveUnconfirmed,
    #[error("document directory already exists")]
    DirectoryExists,
    #[error("Git executable is unavailable")]
    GitUnavailable,
    #[error("Git operation failed")]
    GitFailed,
    #[error("Git operation timed out")]
    GitTimeout,
    #[error("Git branch or project path changed; refresh before creating")]
    GitChanged,
    #[error("Git branch already exists")]
    BranchExists,
    #[error("branch creation is unavailable in this repository state")]
    GitBranchUnavailable,
    /// The branch transition is retained; callers must refresh before retrying.
    #[error("branch was created but directory creation failed")]
    PartialBranch,
    #[error("invalid relative directory")]
    InvalidPath,
    #[error("directory escapes the authorized boundary")]
    OutsideWorkspace,
    #[error("directory does not exist")]
    NotFound,
    #[error("directory budget exceeded")]
    BudgetExceeded,
    #[error("filesystem operation failed")]
    Io(#[from] std::io::Error),
    #[error("{operation} failed")]
    IoOperation {
        operation: &'static str,
        #[source]
        source: std::io::Error,
    },
    #[error("settings operation failed")]
    Storage(#[from] rusqlite::Error),
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SkillDocument {
    source: String,
    profiles: std::collections::BTreeMap<String, SkillProfile>,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SkillProfile {
    mode: String,
    values: std::collections::BTreeMap<String, String>,
    refs: std::collections::BTreeMap<String, String>,
    target: String,
    connection: String,
}

fn validate_skill_document(doc: &str) -> Result<(), WorkspaceError> {
    if doc.len() > 64 * 1024 {
        return Err(WorkspaceError::InvalidPath);
    }
    let parsed: SkillDocument =
        serde_json::from_str(doc).map_err(|_| WorkspaceError::InvalidPath)?;
    let hex = |v: &str| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit());
    let key = |v: &str| {
        !v.is_empty()
            && v.len() <= 128
            && v.bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    };
    if !matches!(parsed.source.as_str(), "bundled" | "local")
        || parsed.profiles.len() > 64
        || parsed.profiles.iter().any(|(scope, p)| {
            !hex(scope)
                || !matches!(p.mode.as_str(), "managed" | "compat")
                || (!p.target.is_empty() && !hex(&p.target))
                || (!p.connection.is_empty() && !hex(&p.connection))
                || p.values.len() + p.refs.len() > 64
                || p.values.iter().any(|(k, v)| {
                    !key(k)
                        || v.len() > 4096
                        || v.contains('\0')
                        || [
                            "PASSWORD", "SECRET", "TOKEN", "API_KEY", "ES_AUTH", "USERNAME",
                        ]
                        .iter()
                        .any(|suffix| k.ends_with(suffix))
                })
                || p.refs
                    .iter()
                    .any(|(k, v)| !key(k) || !hex(v) || p.values.contains_key(k))
        })
    {
        return Err(WorkspaceError::InvalidPath);
    }
    Ok(())
}

/// Blocking workspace operations; the SQLite connection never leaves its owning thread.
pub struct Workspaces {
    pub(crate) settings: Settings,
}

/// Profile-local snapshot. Only opaque credential identifiers may appear in the document.
#[derive(Debug)]
pub struct SkillSettings {
    pub revision: u32,
    pub document: Option<String>,
    pub conflict: bool,
}

impl Workspaces {
    /// Read or atomically change the selected source and its settings.
    /// # Errors
    /// Returns invalid input for malformed records and storage errors for SQLite failures.
    pub fn skill_settings(
        &mut self,
        id: &str,
        root: &Path,
        name: &str,
        update: Option<(u32, String)>,
    ) -> Result<SkillSettings, WorkspaceError> {
        if name.is_empty()
            || name.len() > 128
            || !name.split('-').all(|part| {
                !part.is_empty()
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            })
        {
            return Err(WorkspaceError::InvalidPath);
        }
        if let Some((_, doc)) = &update {
            validate_skill_document(doc)?;
        }
        self.settings.skill(id, root, name, update)
    }

    /// Open durable settings outside the installation directory.
    ///
    /// # Errors
    /// Returns filesystem or SQLite initialization errors. Missing database parents are created.
    pub fn open(database: &Path) -> Result<Self, WorkspaceError> {
        Ok(Self {
            settings: Settings::open(database)?,
        })
    }

    /// Register a successfully stored requirement without retaining document text.
    pub fn track_requirement(&mut self, key: &str) -> Result<(), WorkspaceError> {
        self.settings.track(key)
    }

    /// Read only the saved setting; filesystem work belongs to the file executor.
    /// # Errors
    /// Returns a database error. The caller supplies the canonical registered root.
    pub fn project_path(&self, id: &str, root: &Path) -> Result<String, WorkspaceError> {
        self.settings.read(id, root)
    }

    /// Persist an already validated path while the caller holds the workspace mutation guard.
    /// # Errors
    /// Returns invalid-path or database errors.
    pub fn store_project_path(
        &mut self,
        id: &str,
        root: &Path,
        value: &str,
    ) -> Result<(), WorkspaceError> {
        self.settings
            .write(id, root, &filesystem::relative_path(value)?)
    }

    pub(crate) fn location(
        &self,
        id: &str,
        workspace: &Path,
    ) -> Result<WorkspaceLocation, WorkspaceError> {
        let root = filesystem::workspace_root(workspace)?;
        WorkspaceLocation::new(root.clone(), self.project_path(id, &root)?)
    }

    /// Inspect the saved location synchronously.
    /// # Errors
    /// Returns path, database, discovery or filesystem errors.
    pub fn inspect(&self, id: &str, workspace: &Path) -> Result<WorkspaceSnapshot, WorkspaceError> {
        self.location(id, workspace)?.inspect()
    }

    /// Validate discovery before persisting a setting; does not create the document root.
    /// # Errors
    /// Returns path, discovery, filesystem or database errors.
    pub fn set_project_path(
        &mut self,
        id: &str,
        workspace: &Path,
        value: &str,
    ) -> Result<WorkspaceSnapshot, WorkspaceError> {
        let root = filesystem::workspace_root(workspace)?;
        let location = WorkspaceLocation::new(root.clone(), value.to_owned())?;
        let snapshot = location.inspect()?;
        self.store_project_path(id, &root, &snapshot.project_path)?;
        Ok(snapshot)
    }

    /// Resolve a listed directory using saved settings.
    /// # Errors
    /// Returns path, discovery, filesystem or database errors.
    pub fn resolve_directory(
        &self,
        id: &str,
        workspace: &Path,
        selected: &str,
    ) -> Result<PathBuf, WorkspaceError> {
        self.location(id, workspace)?.resolve_directory(selected)
    }
}

/// An immutable setting snapshot with no database connection.
/// The runtime retains the workspace guard from settings acquisition through mutation.
pub struct WorkspaceLocation {
    pub(crate) root: PathBuf,
    pub(crate) project_path: String,
    pub(crate) cases: Option<(PathBuf, String)>,
}

impl WorkspaceLocation {
    /// Bind a validated relative setting to the authorized canonical workspace.
    /// # Errors
    /// Returns invalid or unavailable workspace paths.
    pub fn new(root: PathBuf, project_path: String) -> Result<Self, WorkspaceError> {
        Ok(Self {
            root: filesystem::workspace_root(&root)?,
            project_path: filesystem::relative_path(&project_path)?,
            cases: None,
        })
    }

    /// Discover directories without touching SQLite or creating directories.
    /// # Errors
    /// Returns filesystem, boundary or discovery-budget errors.
    pub fn inspect(&self) -> Result<WorkspaceSnapshot, WorkspaceError> {
        let document_root = filesystem::resolve(&self.root, &self.project_path)?;
        let mut directories = match &document_root {
            Some(path) => filesystem::directories(path)?,
            None => Vec::new(),
        };
        self.list_traces(&mut directories)?;
        Ok(WorkspaceSnapshot {
            project_path: self.project_path.clone(),
            exists: document_root.is_some() || !directories.is_empty(),
            directories,
        })
    }

    pub(crate) fn resolve_directory_at(
        &self,
        expected: &str,
        selected: &str,
    ) -> Result<PathBuf, WorkspaceError> {
        if self.project_path != expected {
            return Err(WorkspaceError::FileChanged);
        }
        self.resolve_directory(selected)
    }

    /// Resolve a currently listed directory; the Host rechecks before opening it.
    /// # Errors
    /// Returns missing, unlisted, escaping or invalid paths and filesystem errors.
    pub fn resolve_directory(&self, selected: &str) -> Result<PathBuf, WorkspaceError> {
        if let Some(path) = self.trace_path(selected)? {
            return Ok(path);
        }
        let docs =
            filesystem::resolve(&self.root, &self.project_path)?.ok_or(WorkspaceError::NotFound)?;
        let selected = filesystem::relative_path(selected)?;
        if !filesystem::directories(&docs)?
            .iter()
            .any(|entry| entry.path == selected)
        {
            return Err(WorkspaceError::NotFound);
        }
        filesystem::resolve(&docs, &selected)?.ok_or(WorkspaceError::NotFound)
    }
}
