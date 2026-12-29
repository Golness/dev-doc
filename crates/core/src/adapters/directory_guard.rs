//! Pin Windows directory ancestry while a path-based mutation crosses its commit boundary.

use crate::workspace::WorkspaceError;
use std::path::Path;

/// Keep directories open without write/delete sharing, blocking rename and reparse changes.
/// Only Windows x64 is a supported mutation target; other targets retain canonical rechecks.
pub(crate) struct DirectoryGuard {
    #[cfg(windows)]
    _handles: Vec<std::fs::File>,
}

impl DirectoryGuard {
    /// Pin existing canonical directories from the authorized `root` through `path`.
    /// Hold the returned guard across path validation and the read or mutation boundary.
    /// Dropping it releases every handle; failed acquisition releases partial handles too.
    ///
    /// # Errors
    /// Reject paths outside the root, noncanonical/reparse paths and filesystem failures.
    /// A Windows sharing/access failure is returned without an unprotected retry.
    pub(crate) fn acquire(root: &Path, path: &Path) -> Result<Self, WorkspaceError> {
        if !path.starts_with(root) {
            return Err(WorkspaceError::OutsideWorkspace);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const GENERIC_READ: u32 = 0x8000_0000;
            const FILE_SHARE_READ: u32 = 1;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
            let mut handles = Vec::new();
            // Lock only the authorized root and its descendants, never unrelated profile parents.
            let ancestors: Vec<_> = path
                .ancestors()
                .take_while(|directory| directory.starts_with(root))
                .collect();
            for directory in ancestors.into_iter().rev() {
                let handle = std::fs::OpenOptions::new()
                    // GENERIC_READ participates in share checks; attribute-only access does not
                    // protect against another handle renaming the pinned directory.
                    .access_mode(GENERIC_READ)
                    .share_mode(FILE_SHARE_READ)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(directory)
                    .map_err(|error| WorkspaceError::IoOperation {
                        operation: "pin document ancestry",
                        source: error,
                    })?;
                if !handle.metadata()?.is_dir()
                    || std::fs::symlink_metadata(directory)?
                        .file_type()
                        .is_symlink()
                    || std::fs::canonicalize(directory)? != directory
                {
                    return Err(WorkspaceError::OutsideWorkspace);
                }
                handles.push(handle);
            }
            Ok(Self { _handles: handles })
        }
        #[cfg(not(windows))]
        {
            if std::fs::canonicalize(path)? != path {
                return Err(WorkspaceError::OutsideWorkspace);
            }
            Ok(Self {})
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn pinned_ancestry_blocks_rename_but_allows_child_writes()
    -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let parent = std::fs::canonicalize(temp.path())?;
        let directory = parent.join("documents");
        std::fs::create_dir(&directory)?;
        let guard = DirectoryGuard::acquire(&parent, &directory)?;
        assert!(std::fs::rename(&directory, parent.join("moved")).is_err());
        use std::os::windows::fs::OpenOptionsExt;
        assert!(
            std::fs::OpenOptions::new()
                .write(true)
                .custom_flags(0x0200_0000)
                .open(&directory)
                .is_err()
        );
        std::fs::write(directory.join("draft.md"), "content")?;
        std::fs::create_dir(directory.join("new"))?;
        assert_eq!(
            std::fs::read_to_string(directory.join("draft.md"))?,
            "content"
        );
        drop(guard);
        std::fs::rename(&directory, parent.join("moved"))?;
        Ok(())
    }
}
