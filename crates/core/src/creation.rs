//! Directory creation and branch-derived navigation share a single identity model.
use crate::{
    adapters::{filesystem, git},
    branch::{
        BranchKind, Identity, branch_identity, branch_name, branch_slug, matching_directories,
        segment, valid_date,
    },
    workspace::{WorkspaceError, WorkspaceLocation, WorkspaceSnapshot, Workspaces},
};
use std::{
    fs,
    path::{Path, PathBuf},
};

/// Read-only preflight for creation and branch-based directory selection.
pub struct CreationContext {
    pub snapshot: WorkspaceSnapshot,
    pub repository: bool,
    /// Absent outside a repository or when HEAD is detached.
    pub branch: Option<String>,
    /// Absent outside a repository or before its first commit.
    pub head: Option<String>,
    /// Branch identity takes precedence over Git user.name; neither may be available.
    pub developer: String,
    /// Requires the repository root, a committed attached HEAD and no Git operation in progress.
    pub can_create_branch: bool,
    pub identity: Option<Identity>,
    /// Unique match relative to the configured document root.
    pub existing_directory: Option<String>,
    /// Multiple matches must not be resolved by arbitrarily selecting the first.
    pub ambiguous: bool,
    pub candidates: Vec<String>,
}
/// User input and preflight values rechecked immediately before creation.
pub struct CreateDirectory {
    /// One portable directory segment; this is not an authenticated caller identity.
    pub developer: String,
    /// Calendar date in YYYY-MM-DD format with a year from 1970 through 9999.
    pub date: String,
    pub title: String,
    pub create_branch: bool,
    pub branch_kind: BranchKind,
    /// Echo the preflight branch, commit and configured path to reject stale drafts.
    pub expected_branch: Option<String>,
    pub expected_head: Option<String>,
    pub expected_project_path: String,
}
/// Successful filesystem creation, with the resulting branch state.
pub struct CreatedDirectory {
    /// Slash-separated path relative to the configured document root.
    pub directory: String,
    pub branch: Option<String>,
    pub branch_created: bool,
}

impl WorkspaceLocation {
    /// Read saved settings, Git state and any unique matching directory without mutating them.
    ///
    /// The Host supplies the registered workspace path and its settings identity.
    /// This snapshot is a preflight hint; creation rechecks it because external tools can change Git.
    ///
    /// # Errors
    /// Returns path, discovery-budget, storage or Git errors; an ordinary non-repository is valid.
    pub fn creation_context(&self) -> Result<CreationContext, WorkspaceError> {
        self.creation_context_cancellable(&|| false)
    }

    /// Inspect while allowing the executor to stop Git before its next side effect.
    /// # Errors
    /// Returns discovery, Git or cancellation errors.
    pub fn creation_context_cancellable(
        &self,
        cancelled: &impl Fn() -> bool,
    ) -> Result<CreationContext, WorkspaceError> {
        let root = filesystem::workspace_root(&self.root)?;
        let snapshot = self.inspect()?;
        let state = git::Git { cancelled }.inspect(&root)?;
        let branch = state.as_ref().and_then(|item| item.branch.clone());
        let identity = branch.as_deref().and_then(branch_identity);
        let candidates = identity
            .as_ref()
            .map(|item| matching_directories(&snapshot, item))
            .unwrap_or_default();
        let existing_directory = match candidates.as_slice() {
            [only] => Some(only.clone()),
            _ => None,
        };
        let ambiguous = candidates.len() > 1;
        Ok(CreationContext {
            snapshot,
            repository: state.is_some(),
            branch,
            head: state.as_ref().and_then(|item| item.head.clone()),
            developer: identity
                .as_ref()
                .and_then(|item| item.developer.clone())
                .unwrap_or_else(|| {
                    state
                        .as_ref()
                        .map_or(String::new(), |item| item.developer.clone())
                }),
            can_create_branch: state.as_ref().is_some_and(|item| item.can_create_branch),
            identity,
            existing_directory,
            ambiguous,
            candidates,
        })
    }

    /// Create developer/YYYY-MM-DD-title under the saved document root.
    ///
    /// Rechecks the expected path, branch and commit before side effects. If requested, creates
    /// and switches to a same-commit branch before creating directories; user files and index
    /// are not checked out. The synchronous wrapper runs through completion.
    ///
    /// # Errors
    /// Rejects invalid names, stale preflight values, duplicates and unsafe paths. Git failures
    /// propagate before mkdir. PartialBranch means the branch transition succeeded but mkdir
    /// failed; the branch is retained. Filesystem failures can leave newly created parent
    /// directories, so callers must refresh state before retrying rather than assume rollback.
    pub fn create_directory(
        &self,
        request: CreateDirectory,
    ) -> Result<CreatedDirectory, WorkspaceError> {
        self.create_directory_cancellable(&request, &|| false)
    }

    /// Cancel before commit; a successful branch transition is retained and mkdir is finished.
    /// # Errors
    /// Returns validation, Git, cancellation or filesystem errors, including partial creation.
    pub fn create_directory_cancellable(
        &self,
        request: &CreateDirectory,
        cancelled: &impl Fn() -> bool,
    ) -> Result<CreatedDirectory, WorkspaceError> {
        if cancelled() {
            return Err(WorkspaceError::Cancelled);
        }
        segment(&request.developer)?;
        segment(&request.title)?;
        if !valid_date(&request.date) {
            return Err(WorkspaceError::InvalidPath);
        }
        let root = filesystem::workspace_root(&self.root)?;
        let current = self.creation_context_cancellable(cancelled)?;
        if current.snapshot.project_path != request.expected_project_path
            || current.branch != request.expected_branch
            || current.head != request.expected_head
        {
            return Err(WorkspaceError::GitChanged);
        }
        // A fresh branch has its own identity; the source branch may already have documents.
        if !request.create_branch && (current.existing_directory.is_some() || current.ambiguous) {
            return Err(WorkspaceError::DirectoryExists);
        }
        let directory = format!("{}/{}-{}", request.developer, request.date, request.title);
        let full = format!("{}/{}", current.snapshot.project_path, directory);
        if filesystem::resolve(&root, &full)?.is_some() {
            return Err(WorkspaceError::DirectoryExists);
        }
        check_existing_parents(&root, &full)?;
        let mut branch = current.branch;
        if request.create_branch {
            if !current.can_create_branch {
                return Err(WorkspaceError::GitBranchUnavailable);
            }
            let (Some(from), Some(head)) = (&branch, &current.head) else {
                return Err(WorkspaceError::GitBranchUnavailable);
            };
            let name = branch_name(
                request.branch_kind,
                &request.developer,
                &request.date,
                &request.title,
            );
            if branch_slug(&request.title).is_empty() {
                return Err(WorkspaceError::InvalidPath);
            }
            git::Git { cancelled }.create_branch(&root, &name, from, head)?;
            branch = Some(name);
        }
        if !request.create_branch && cancelled() {
            return Err(WorkspaceError::Cancelled);
        }
        // Git and the filesystem do not share a transaction; never reset a committed branch here.
        if let Err(error) = create_exclusive(&root, &full) {
            return Err(if request.create_branch {
                WorkspaceError::PartialBranch
            } else {
                error
            });
        }
        Ok(CreatedDirectory {
            directory,
            branch,
            branch_created: request.create_branch,
        })
    }
}

fn check_existing_parents(root: &Path, relative: &str) -> Result<(), WorkspaceError> {
    let mut current = root.to_owned();
    for part in relative.split('/') {
        let path = current.join(part);
        match fs::symlink_metadata(&path) {
            Ok(_) => current = canonical_child(root, &current, &path)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

// Follow the filesystem's actual spelling without accepting links or redirected parents.
fn canonical_child(root: &Path, parent: &Path, path: &Path) -> Result<PathBuf, WorkspaceError> {
    let metadata = fs::symlink_metadata(path)?;
    let actual = fs::canonicalize(path)?;
    if metadata.file_type().is_symlink()
        || !metadata.is_dir()
        || !actual.is_dir()
        || actual.parent() != Some(parent)
        || !actual.starts_with(root)
    {
        return Err(WorkspaceError::OutsideWorkspace);
    }
    Ok(actual)
}

// Pin each Windows ancestor before mkdir, retaining guards through the complete operation.
pub(crate) fn create_exclusive(root: &Path, relative: &str) -> Result<PathBuf, WorkspaceError> {
    let parts: Vec<_> = relative.split('/').collect();
    let mut parent = root.to_owned();
    let mut guards = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        guards.push(crate::adapters::directory_guard::DirectoryGuard::acquire(
            root, &parent,
        )?);
        if fs::canonicalize(&parent)? != parent || !parent.starts_with(root) {
            return Err(WorkspaceError::OutsideWorkspace);
        }
        let path = parent.join(part);
        let leaf = index + 1 == parts.len();
        match fs::create_dir(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && !leaf => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(WorkspaceError::DirectoryExists);
            }
            Err(error) => return Err(error.into()),
        }
        parent = canonical_child(root, &parent, &path)?;
    }
    Ok(parent)
}

impl Workspaces {
    /// Inspect creation context using durable settings.
    /// # Errors
    /// Returns storage, path, discovery or Git errors.
    pub fn creation_context(
        &self,
        id: &str,
        workspace: &Path,
    ) -> Result<CreationContext, WorkspaceError> {
        self.location(id, workspace)?.creation_context()
    }
    /// Create under durable settings; synchronous callers must serialize mutations.
    /// # Errors
    /// Returns validation, storage, Git or filesystem errors, including partial branch creation.
    pub fn create_directory(
        &self,
        id: &str,
        workspace: &Path,
        request: CreateDirectory,
    ) -> Result<CreatedDirectory, WorkspaceError> {
        self.location(id, workspace)?.create_directory(request)
    }
}
