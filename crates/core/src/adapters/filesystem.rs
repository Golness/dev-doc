//! Bounded, read-only discovery with actual filesystem boundary checks.

use crate::workspace::{DocumentDirectory, WorkspaceError};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

const MAX_RELATIVE_PATH_BYTES: usize = 4096;
const MAX_DISCOVERY_ENTRIES: usize = 4096;
const MAX_DISCOVERY_TEXT_BYTES: usize = 512 * 1024;

/// Resolve the registered workspace to its actual directory identity.
/// # Errors
/// Rejects relative, missing or non-directory roots and filesystem failures.
pub fn workspace_root(path: &Path) -> Result<PathBuf, WorkspaceError> {
    if !path.is_absolute() {
        return Err(WorkspaceError::InvalidPath);
    }
    let root = fs::canonicalize(path)?;
    if !root.is_dir() {
        return Err(WorkspaceError::NotFound);
    }
    Ok(root)
}

/// Normalize separators and reject traversal, empty segments and nonportable path characters.
/// This is lexical validation only; resolve performs the checks against the actual filesystem.
pub(crate) fn relative_path(value: &str) -> Result<String, WorkspaceError> {
    let value = value.replace('\\', "/");
    if value.is_empty()
        || value.len() > MAX_RELATIVE_PATH_BYTES
        || value.split('/').any(|part| {
            part.is_empty()
                || part == "."
                || part == ".."
                || part.ends_with(['.', ' '])
                || part
                    .chars()
                    .any(|ch| ch.is_control() || ":*?\"<>|".contains(ch))
        })
    {
        return Err(WorkspaceError::InvalidPath);
    }
    Ok(value)
}

/// Resolve beneath a canonical root, returning None only for an ordinary missing component.
/// Existing targets must remain directories inside root; dangling links are rejected.
pub(crate) fn resolve(root: &Path, relative: &str) -> Result<Option<PathBuf>, WorkspaceError> {
    let relative = relative_path(relative)?;
    let mut current = root.to_path_buf();
    for part in relative.split('/') {
        let candidate = current.join(part);
        match fs::canonicalize(&candidate) {
            Ok(path) if path.starts_with(root) && path.is_dir() => current = path,
            Ok(_) => return Err(WorkspaceError::OutsideWorkspace),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return match fs::symlink_metadata(&candidate) {
                    Err(missing) if missing.kind() == ErrorKind::NotFound => Ok(None),
                    _ => Err(WorkspaceError::OutsideWorkspace),
                };
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(Some(current))
}

fn dated(name: &str) -> bool {
    let bytes = name.as_bytes();
    let prefix = |digits: &[usize], hyphens: &[usize], length: usize| {
        bytes.len() > length
            && digits
                .iter()
                .all(|i| bytes.get(*i).is_some_and(u8::is_ascii_digit))
            && hyphens.iter().all(|i| bytes.get(*i) == Some(&b'-'))
    };
    prefix(&[0, 1, 2, 3, 5, 6, 8, 9], &[4, 7, 10], 11) || prefix(&[0, 1, 3, 4], &[2, 5], 6)
}

/// List direct directories, replacing a non-dated parent with its dated children when present.
/// Discovery is two levels deep with a shared 4096-entry budget and 512 KiB of result text.
/// Hidden entries and symlinks are excluded; escaping links fail the complete read.
pub(crate) fn directories(root: &Path) -> Result<Vec<DocumentDirectory>, WorkspaceError> {
    let mut remaining = MAX_DISCOVERY_ENTRIES;
    let mut text = 0_usize;
    let mut result = Vec::new();
    for name in children(root, root, &mut remaining)? {
        let mut nested = Vec::new();
        if !dated(&name) {
            let parent = resolve(root, &name)?.ok_or(WorkspaceError::NotFound)?;
            for child in children(root, &parent, &mut remaining)? {
                if dated(&child) {
                    nested.push(DocumentDirectory {
                        name: child.clone(),
                        path: format!("{name}/{child}"),
                    });
                }
            }
        }
        if nested.is_empty() {
            nested.push(DocumentDirectory {
                name: name.clone(),
                path: name,
            });
        }
        for entry in nested {
            text = text
                .checked_add(entry.name.len() + entry.path.len())
                .ok_or(WorkspaceError::BudgetExceeded)?;
            if text > MAX_DISCOVERY_TEXT_BYTES {
                return Err(WorkspaceError::BudgetExceeded);
            }
            result.push(entry);
        }
    }
    result.sort_by(|left, right| right.path.cmp(&left.path));
    Ok(result)
}

fn children(
    root: &Path,
    parent: &Path,
    remaining: &mut usize,
) -> Result<Vec<String>, WorkspaceError> {
    let mut result = Vec::new();
    for entry in fs::read_dir(parent)? {
        *remaining = remaining
            .checked_sub(1)
            .ok_or(WorkspaceError::BudgetExceeded)?;
        let entry = entry?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| WorkspaceError::InvalidPath)?;
        if name.starts_with('.') {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            let target = fs::canonicalize(entry.path())?;
            if !target.starts_with(root) {
                return Err(WorkspaceError::OutsideWorkspace);
            }
            continue;
        }
        if !kind.is_dir() {
            continue;
        }
        let path = fs::canonicalize(entry.path())?;
        if !path.starts_with(root) || path.parent() != Some(parent) {
            return Err(WorkspaceError::OutsideWorkspace);
        }
        result.push(name);
    }
    Ok(result)
}
