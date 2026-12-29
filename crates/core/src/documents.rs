//! Document discovery and bounded text editing beneath the selected document directory.

use crate::{
    adapters::document_files,
    workspace::{WorkspaceError, WorkspaceLocation, Workspaces},
};
use std::path::Path;

// Stable names are shared by creation, conflict checks and revision hashing.
const REQUIREMENT_SUFFIX: &str = "需求文档";
const DESIGN_SUFFIX: &str = "技术方案";
const COMMENTS_FILE: &str = "评论.md";
const ATTACHMENTS_FILE: &str = "附件清单.md";
const RAW_FILE: &str = "云效原始数据.json";

fn writing_path(title: &str, suffix: &str) -> String {
    format!("{title}-{suffix}.md")
}

/// File metadata with a slash-separated path relative to the selected directory.
#[derive(Debug)]
pub struct DocumentFile {
    pub path: String,
    pub size: u64,
    pub folder: bool,
    /// Milliseconds since the Unix epoch, or None for an unrepresentable timestamp.
    pub modified: Option<u64>,
}

/// A file selection bound to the configured document root observed by its caller.
pub struct FileSelection<'a> {
    pub project_path: &'a str,
    pub directory: &'a str,
    pub path: &'a str,
}

/// Single-entry changes never overwrite a destination or recursively remove a directory.
pub enum EntryChange {
    CreateFile,
    CreateFolder,
    RenameFile { name: String, expected: String },
    DeleteFile { expected: String },
    RenameFolder { name: String },
    DeleteFolder,
}

/// A complete replacement for the four text files presented for user confirmation.
pub struct RequirementUpdate {
    pub expected_revision: String,
    pub serial: String,
    pub body: String,
    pub comments: String,
    pub attachments: String,
    pub raw: String,
}

fn workitem_id(raw: &str, serial: &str) -> Result<String, WorkspaceError> {
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| WorkspaceError::FileChanged)?;
    let item = &value["workitem"];
    if item["serialNumber"].as_str() != Some(serial) {
        return Err(WorkspaceError::FileChanged);
    }
    item["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or(WorkspaceError::FileChanged)
}

impl WorkspaceLocation {
    /// Save a loaded file or publish a new writing document without replacing an existing file.
    /// # Errors
    /// Rejects stale branches, paths, content baselines and uncertain filesystem commits.
    pub fn save_file(
        &self,
        selection: FileSelection<'_>,
        text: &str,
        expected: Option<&str>,
        expected_branch: Option<&str>,
        cancelled: &impl Fn() -> bool,
    ) -> Result<String, WorkspaceError> {
        let root = self.resolve_directory_at(selection.project_path, selection.directory)?;
        if cancelled() {
            return Err(WorkspaceError::Cancelled);
        }
        if let Some(target) = self.trace_target(selection.directory)? {
            let design = target.demand().replace("需求文档.md", "技术方案.md");
            let git = crate::adapters::git::Git { cancelled };
            let state = git.inspect(&self.root)?.ok_or(WorkspaceError::GitChanged)?;
            if selection.path != design
                || expected_branch != state.branch.as_deref()
                || !target.matches(
                    state.branch.as_deref().unwrap_or_default(),
                    state.head.as_deref().unwrap_or_default(),
                )
            {
                return Err(WorkspaceError::GitChanged);
            }
        } else if let Some(branch) = expected_branch {
            let (_, body) = self.requirement_target(
                selection.project_path,
                selection.directory,
                branch,
                cancelled,
            )?;
            let design = body
                .strip_suffix("需求文档.md")
                .map(|prefix| format!("{prefix}{DESIGN_SUFFIX}.md"));
            if selection.path != body && design.as_deref() != Some(selection.path) {
                return Err(WorkspaceError::GitChanged);
            }
        } else if expected.is_none() || document_files::main_document(selection.path) {
            return Err(WorkspaceError::GitChanged);
        }
        if cancelled() {
            return Err(WorkspaceError::Cancelled);
        }
        match expected {
            Some(original) => document_files::write(&root, selection.path, text, original)?,
            None => document_files::create(&root, selection.path, text)?,
        }
        Ok(text.to_owned())
    }

    /// Recheck all four files under the workspace mutation lock, publishing the body last.
    /// # Errors
    /// Refuses a changed branch, item, revision or file. An uncertain save requires inspection.
    pub fn replace_requirement(
        &self,
        project: &str,
        directory: &str,
        branch: &str,
        update: &RequirementUpdate,
        cancelled: &impl Fn() -> bool,
    ) -> Result<String, WorkspaceError> {
        use sha2::{Digest, Sha256};
        let (root, body) = self.requirement_target(project, directory, branch, cancelled)?;
        let paths = [COMMENTS_FILE, ATTACHMENTS_FILE, RAW_FILE, body.as_str()];
        let candidates = [
            &update.comments,
            &update.attachments,
            &update.raw,
            &update.body,
        ];
        let mut originals = Vec::with_capacity(paths.len());
        let mut hash = Sha256::new();
        // UTF-8 text cannot contain NUL. Host and Worker use the same ordered delimiter.
        for (path, text) in paths.iter().zip(candidates) {
            let original = document_files::read(&root, path)?;
            document_files::validate_text(path, text, &original)?;
            hash.update(original.as_bytes());
            hash.update([0]);
            originals.push(original);
        }
        if format!("{:x}", hash.finalize()) != update.expected_revision
            || workitem_id(&originals[2], &update.serial)?
                != workitem_id(&update.raw, &update.serial)?
        {
            return Err(WorkspaceError::FileChanged);
        }
        if cancelled() {
            return Err(WorkspaceError::Cancelled);
        }
        if (crate::adapters::git::Git { cancelled })
            .current_branch(&self.root)?
            .as_deref()
            != Some(branch)
        {
            return Err(WorkspaceError::GitChanged);
        }
        // After admission, finish or compensate each confirmed write. Never roll back
        // over an external edit. Per-file recovery companions survive uncertain I/O.
        for (i, path) in paths.iter().enumerate() {
            if &originals[i] == candidates[i] {
                continue;
            }
            if let Err(error) = document_files::write(&root, path, candidates[i], &originals[i]) {
                let mut uncertain = false;
                for j in (0..i).rev() {
                    if &originals[j] != candidates[j]
                        && document_files::write(&root, paths[j], &originals[j], candidates[j])
                            .is_err()
                    {
                        uncertain = true;
                    }
                }
                return Err(if uncertain {
                    WorkspaceError::FileSaveUnconfirmed
                } else {
                    error
                });
            }
        }
        Ok(body)
    }

    pub(crate) fn requirement_target(
        &self,
        project: &str,
        directory: &str,
        branch: &str,
        cancelled: &impl Fn() -> bool,
    ) -> Result<(std::path::PathBuf, String), WorkspaceError> {
        let context = self.creation_context_cancellable(cancelled)?;
        if context.branch.as_deref() != Some(branch)
            || context.ambiguous
            || context.existing_directory.as_deref() != Some(directory)
        {
            return Err(WorkspaceError::GitChanged);
        }
        let title = context.identity.ok_or(WorkspaceError::GitChanged)?.title;
        let root = self.resolve_directory_at(project, directory)?;
        Ok((root, writing_path(&title, REQUIREMENT_SUFFIX)))
    }

    /// Publish one immutable part only in the directory of the current branch.
    /// # Errors
    /// Rejects stale selection, unsafe content, or an existing file with different bytes.
    pub fn put_requirement(
        &self,
        project: &str,
        directory: &str,
        branch: &str,
        part: &str,
        encoded: &str,
        cancelled: &impl Fn() -> bool,
    ) -> Result<String, WorkspaceError> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let (root, body) = self.requirement_target(project, directory, branch, cancelled)?;
        if cancelled() {
            return Err(WorkspaceError::Cancelled);
        }
        let path = match part {
            "body" => body,
            "comments" => COMMENTS_FILE.to_owned(),
            "attachments" => ATTACHMENTS_FILE.to_owned(),
            "raw" => RAW_FILE.to_owned(),
            "image" => return crate::adapters::document_images::put(&root, &body, encoded),
            _ => {
                return crate::adapters::document_images::store(
                    &root,
                    &body,
                    encoded,
                    Some(
                        part.strip_prefix("file:")
                            .ok_or(WorkspaceError::InvalidPath)?,
                    ),
                );
            }
        };
        let data = STANDARD
            .decode(encoded)
            .map_err(|_| WorkspaceError::InvalidPath)?;
        let text = std::str::from_utf8(&data).map_err(|_| WorkspaceError::InvalidPath)?;
        match document_files::read(&root, &path) {
            Ok(previous) if previous == text => (),
            Ok(_) => return Err(WorkspaceError::DirectoryExists),
            Err(WorkspaceError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
                document_files::create(&root, &path, text)?
            }
            Err(e) => return Err(e),
        }
        Ok(path)
    }

    /// Store a raster attachment beside a saved or not-yet-saved Markdown document.
    /// # Errors
    /// Rejects stale settings, path escapes, invalid/oversized images and storage failures.
    pub fn put_image(
        &self,
        selection: FileSelection<'_>,
        base64: &str,
    ) -> Result<String, WorkspaceError> {
        let root = self.resolve_directory_at(selection.project_path, selection.directory)?;
        crate::adapters::document_images::put(&root, selection.path, base64)
    }

    /// Read only a content-addressed attachment belonging to this document's asset directory.
    /// # Errors
    /// Rejects unauthorized paths, corrupt images, unsupported documents and I/O failures.
    pub fn read_image(
        &self,
        selection: FileSelection<'_>,
        source: &str,
    ) -> Result<(String, String), WorkspaceError> {
        let root = self.resolve_directory_at(selection.project_path, selection.directory)?;
        crate::adapters::document_images::read(&root, selection.path, source)
    }

    /// Change a local entry only in the registered directory and project the client inspected.
    /// # Errors
    /// Rejects reserved names, stale contents, aliases, traversal and nonempty folders.
    pub fn change_entry(
        &self,
        selection: FileSelection<'_>,
        change: &EntryChange,
        cancelled: &impl Fn() -> bool,
    ) -> Result<(), WorkspaceError> {
        let root = self.resolve_directory_at(selection.project_path, selection.directory)?;
        if self.trace_target(selection.directory)?.is_some() {
            return Err(WorkspaceError::InvalidPath);
        }
        document_files::change_entry(&root, selection.path, change, cancelled)
    }

    /// List ordinary files recursively, without following symbolic links or junctions.
    ///
    /// # Errors
    /// Rejects unlisted directories, boundary escapes, I/O failures and discovery budgets.
    pub fn list_files(&self, directory: &str) -> Result<Vec<DocumentFile>, WorkspaceError> {
        let root = self.resolve_directory(directory)?;
        document_files::list(&root)
    }

    /// Read a stable regular UTF-8 file, bounded to 256 KiB before JSON encoding.
    ///
    /// This is read-only. The selected directory is reauthorized for each request.
    /// # Errors
    /// Rejects path escapes, links, unsupported/binary files, oversized or changing files and I/O.
    pub fn read_file(&self, selection: FileSelection<'_>) -> Result<String, WorkspaceError> {
        let root = self.resolve_directory_at(selection.project_path, selection.directory)?;
        document_files::read(&root, selection.path)
    }
    /// Replace a supported text file only when its current bytes match the loaded document.
    ///
    /// The runtime serializes mutations of the same workspace. Windows opens an exclusive file handle;
    /// once writing starts, a lost caller does not roll it back. An I/O error may be uncertain.
    /// # Errors
    /// Rejects boundary escapes, unsupported files, oversized content and stale drafts.
    pub fn write_file(
        &self,
        selection: FileSelection<'_>,
        text: &str,
        expected_text: &str,
    ) -> Result<String, WorkspaceError> {
        let root = self.resolve_directory_at(selection.project_path, selection.directory)?;
        if self.trace_target(selection.directory)?.is_some() {
            return Err(WorkspaceError::InvalidPath);
        }
        document_files::write(&root, selection.path, text, expected_text)?;
        Ok(text.to_owned())
    }
}

impl Workspaces {
    /// List files using durable settings.
    /// # Errors
    /// Returns storage, path, filesystem or budget errors.
    pub fn list_files(
        &self,
        id: &str,
        workspace: &Path,
        directory: &str,
    ) -> Result<Vec<DocumentFile>, WorkspaceError> {
        self.location(id, workspace)?.list_files(directory)
    }
    /// Read a file using durable settings.
    /// # Errors
    /// Returns storage, path, filesystem or version errors.
    pub fn read_file(
        &self,
        id: &str,
        workspace: &Path,
        selection: FileSelection<'_>,
    ) -> Result<String, WorkspaceError> {
        self.location(id, workspace)?.read_file(selection)
    }
    /// Save a file using durable settings; synchronous callers must serialize mutations.
    /// # Errors
    /// Returns storage, path, filesystem, version or uncertain-save errors.
    pub fn write_file(
        &self,
        id: &str,
        workspace: &Path,
        selection: FileSelection<'_>,
        text: &str,
        expected: &str,
    ) -> Result<String, WorkspaceError> {
        self.location(id, workspace)?
            .write_file(selection, text, expected)
    }
}
