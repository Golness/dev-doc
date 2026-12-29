//! Bounded regular-file reads; every component must retain its ordinary filesystem identity.

use crate::{documents::DocumentFile, workspace::WorkspaceError};
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

const MAX_BYTES: u64 = 256 * 1024;
const MAX_SCANNED_ENTRIES: usize = 4096;
const MAX_DIRECTORY_DEPTH: u8 = 16;
const MAX_LISTED_FILES: usize = 1024;
const MAX_LISTED_PATH_BYTES: usize = 256 * 1024;

pub(super) fn target(root: &Path, relative: &str) -> Result<PathBuf, WorkspaceError> {
    if fs::canonicalize(root)? != root {
        return Err(WorkspaceError::OutsideWorkspace);
    }
    let relative = super::filesystem::relative_path(relative)?;
    let mut current = root.to_owned();
    for part in relative.split('/') {
        current.push(part);
        let metadata = fs::symlink_metadata(&current)?;
        let actual = fs::canonicalize(&current)?;
        // Comparing the full canonical path also rejects Windows junction aliases.
        if metadata.file_type().is_symlink() || actual != current || !actual.starts_with(root) {
            return Err(WorkspaceError::OutsideWorkspace);
        }
    }
    Ok(current)
}

pub(crate) fn list(root: &Path) -> Result<Vec<DocumentFile>, WorkspaceError> {
    let mut pending = vec![(String::new(), 0_u8)];
    let mut files = Vec::new();
    let mut scanned = 0_usize;
    let mut text = 0_usize;
    while let Some((relative, depth)) = pending.pop() {
        let parent = if relative.is_empty() {
            root.to_owned()
        } else {
            target(root, &relative)?
        };
        let mut children = fs::read_dir(parent)?.peekable();
        if children.peek().is_none() && !relative.is_empty() {
            text += relative.len();
            if files.len() >= MAX_LISTED_FILES || text > MAX_LISTED_PATH_BYTES {
                return Err(WorkspaceError::FileBudgetExceeded);
            }
            files.push(DocumentFile {
                path: relative.clone(),
                size: 0,
                modified: None,
                folder: true,
            });
        }
        for entry in children {
            scanned += 1;
            if scanned > MAX_SCANNED_ENTRIES {
                return Err(WorkspaceError::FileBudgetExceeded);
            }
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| WorkspaceError::InvalidPath)?;
            if name.starts_with('.') {
                continue;
            }
            let path = if relative.is_empty() {
                name
            } else {
                format!("{relative}/{name}")
            };
            if entry.file_type()?.is_symlink() {
                continue;
            }
            let actual = target(root, &path)?;
            let info = fs::metadata(actual)?;
            if info.is_dir() {
                if depth >= MAX_DIRECTORY_DEPTH {
                    return Err(WorkspaceError::FileBudgetExceeded);
                }
                pending.push((path, depth + 1));
            } else if info.is_file() {
                text += path.len();
                if files.len() >= MAX_LISTED_FILES || text > MAX_LISTED_PATH_BYTES {
                    return Err(WorkspaceError::FileBudgetExceeded);
                }
                files.push(DocumentFile {
                    path,
                    size: info.len(),
                    folder: false,
                    modified: info
                        .modified()
                        .ok()
                        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                        .and_then(|duration| u64::try_from(duration.as_millis()).ok()),
                });
            }
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn same(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    a.len() == b.len()
        && a.modified().ok() == b.modified().ok()
        && a.created().ok() == b.created().ok()
}

pub(crate) fn read(root: &Path, relative: &str) -> Result<String, WorkspaceError> {
    let path = target(root, relative)?;
    let parent = path.parent().ok_or(WorkspaceError::InvalidPath)?;
    let _directories = super::directory_guard::DirectoryGuard::acquire(root, parent)?;
    if target(root, relative)? != path {
        return Err(WorkspaceError::FileChanged);
    }
    let observed = fs::metadata(&path)?;
    if !observed.is_file() {
        return Err(WorkspaceError::UnsupportedFile);
    }
    if observed.len() > MAX_BYTES {
        return Err(WorkspaceError::FileTooLarge);
    }
    let file = fs::File::open(&path)?;
    let before = file.metadata()?;
    if !before.is_file() || !same(&observed, &before) {
        return Err(WorkspaceError::FileChanged);
    }
    let mut bytes = Vec::new();
    // A growing file cannot allocate beyond the advertised read budget.
    (&file).take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(WorkspaceError::FileTooLarge);
    }
    if target(root, relative)? != path
        || !same(&before, &file.metadata()?)
        || !same(&before, &fs::metadata(path)?)
    {
        return Err(WorkspaceError::FileChanged);
    }
    let text = String::from_utf8(bytes).map_err(|_| WorkspaceError::UnsupportedFile)?;
    if text.contains('\0') {
        return Err(WorkspaceError::UnsupportedFile);
    }
    Ok(text)
}

/// The exclusive Windows handle keeps other processes from changing or replacing the target
/// between version verification and the final sync. No file is created by this operation.
pub(crate) fn write(
    root: &Path,
    relative: &str,
    text: &str,
    expected: &str,
) -> Result<(), WorkspaceError> {
    write_with_stage(root, relative, text, expected, |_| Ok(()))
}

#[derive(Clone, Copy)]
enum SaveStage {
    Prepared,
    Written,
}

fn write_with_stage(
    root: &Path,
    relative: &str,
    text: &str,
    expected: &str,
    stage: impl Fn(SaveStage) -> std::io::Result<()>,
) -> Result<(), WorkspaceError> {
    validate_text(relative, text, expected)?;
    let path = target(root, relative)?;
    let parent = path.parent().ok_or(WorkspaceError::InvalidPath)?;
    let _directories = super::directory_guard::DirectoryGuard::acquire(root, parent)?;
    if target(root, relative)? != path {
        return Err(WorkspaceError::FileChanged);
    }
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let mut file = options.open(&path)?;
    let info = file.metadata()?;
    if !info.is_file() || info.len() > MAX_BYTES {
        return Err(WorkspaceError::UnsupportedFile);
    }
    let mut bytes = Vec::new();
    (&file).take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes != expected.as_bytes() {
        return Err(WorkspaceError::FileChanged);
    }
    // Reauthorize every component after opening, before the first mutation.
    if target(root, relative)? != path || !same(&info, &fs::symlink_metadata(&path)?) {
        return Err(WorkspaceError::FileChanged);
    }
    // A bounded companion preserves both versions before the destructive write. An unresolved
    // companion is never overwritten: users compare and recover explicitly after interruption.
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(WorkspaceError::InvalidPath)?;
    if path
        .with_file_name(format!(".{filename}.devdoc-new"))
        .try_exists()?
    {
        return Err(WorkspaceError::FileRecoveryRequired);
    }
    let recovery_path = path.with_file_name(format!(".{filename}.devdoc-recovery.json"));
    let mut recovery = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&recovery_path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                WorkspaceError::FileRecoveryRequired
            } else {
                error.into()
            }
        })?;
    let record = serde_json::json!({ "version": 1, "path": relative, "original": expected, "candidate": text });
    let prepared = (|| -> std::io::Result<()> {
        serde_json::to_writer(&mut recovery, &record)?;
        recovery.sync_all()
    })();
    drop(recovery);
    // Preserve even incomplete preparation for inspection; the official file is still unchanged.
    prepared?;
    stage(SaveStage::Prepared)?;
    if target(root, relative)? != path || !same(&info, &fs::symlink_metadata(&path)?) {
        return Err(WorkspaceError::FileChanged);
    }
    file.seek(SeekFrom::Start(0))?;
    let commit = (|| -> std::io::Result<()> {
        file.write_all(text.as_bytes())?;
        file.set_len(text.len() as u64)?;
        file.sync_all()?;
        stage(SaveStage::Written)
    })();
    commit.map_err(|_| WorkspaceError::FileSaveUnconfirmed)?;
    fs::remove_file(recovery_path).map_err(|_| WorkspaceError::FileSaveUnconfirmed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{error::Error, io};

    #[test]
    fn editable_formats_preserve_content_and_reject_stale_saves() -> Result<(), Box<dyn Error>> {
        let samples: serde_json::Value =
            serde_json::from_str(include_str!("../../../../tests/fixtures/file-formats.json"))?;
        let temp = tempfile::tempdir()?;
        let root = fs::canonicalize(temp.path())?;
        for sample in samples["editable"]
            .as_array()
            .ok_or("missing editable samples")?
        {
            let path = sample["path"].as_str().ok_or("missing sample path")?;
            let original = sample["text"].as_str().ok_or("missing sample text")?;
            fs::write(root.join(path), original)?;
            let updated = format!("{original} ");
            assert!(matches!(
                write(&root, path, &updated, "stale"),
                Err(WorkspaceError::FileChanged)
            ));
            write(&root, path, &updated, original)?;
            assert_eq!(fs::read(root.join(path))?, updated.as_bytes());
        }
        for sample in samples["readonly"]
            .as_array()
            .ok_or("missing readonly samples")?
        {
            let path = sample.as_str().ok_or("invalid readonly path")?;
            fs::write(root.join(path), "original")?;
            assert!(matches!(
                write(&root, path, "changed", "original"),
                Err(WorkspaceError::UnsupportedFile)
            ));
        }
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn save_pins_document_ancestry_until_commit() -> Result<(), Box<dyn Error>> {
        let temp = tempfile::tempdir()?;
        let root = fs::canonicalize(temp.path())?;
        fs::create_dir_all(root.join("docs/nested"))?;
        fs::write(root.join("docs/nested/draft.md"), "original")?;
        write_with_stage(
            &root,
            "docs/nested/draft.md",
            "candidate",
            "original",
            |stage| {
                if matches!(stage, SaveStage::Prepared) {
                    assert!(fs::rename(root.join("docs"), root.join("moved")).is_err());
                    assert!(fs::rename(root.join("docs/nested"), root.join("elsewhere")).is_err());
                }
                Ok(())
            },
        )?;
        assert_eq!(
            fs::read_to_string(root.join("docs/nested/draft.md"))?,
            "candidate"
        );
        assert!(
            !root
                .join("docs/nested/.draft.md.devdoc-recovery.json")
                .exists()
        );
        fs::rename(root.join("docs"), root.join("moved"))?;
        Ok(())
    }

    #[test]
    fn save_process_helper() -> Result<(), Box<dyn Error>> {
        let Some(root) = std::env::var_os("DEVDOC_TEST_SAVE_ROOT") else {
            return Ok(());
        };
        let root = PathBuf::from(root);
        let boundary = std::env::var("DEVDOC_TEST_SAVE_STAGE")?;
        write_with_stage(&root, "draft.md", "candidate", "original", |stage| {
            if (boundary == "prepared" && matches!(stage, SaveStage::Prepared))
                || (boundary == "written" && matches!(stage, SaveStage::Written))
            {
                fs::write(root.join("save-reached"), "ready")?;
                loop {
                    std::thread::park();
                }
            }
            Ok(())
        })?;
        Ok(())
    }

    #[test]
    fn killed_writer_retains_recovery_at_each_commit_boundary() -> Result<(), Box<dyn Error>> {
        use std::{
            process::{Command, Stdio},
            thread,
            time::{Duration, Instant},
        };
        for boundary in ["prepared", "written"] {
            let temp = tempfile::tempdir()?;
            let root = fs::canonicalize(temp.path())?;
            fs::write(root.join("draft.md"), "original")?;
            let mut child = Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    "adapters::document_files::tests::save_process_helper",
                ])
                .env("DEVDOC_TEST_SAVE_ROOT", &root)
                .env("DEVDOC_TEST_SAVE_STAGE", boundary)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            let deadline = Instant::now() + Duration::from_secs(5);
            while !root.join("save-reached").exists() {
                if Instant::now() > deadline || child.try_wait()?.is_some() {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("writer did not reach save barrier".into());
                }
                thread::sleep(Duration::from_millis(5));
            }
            child.kill()?;
            child.wait()?;
            let actual = fs::read_to_string(root.join("draft.md"))?;
            assert_eq!(
                actual,
                if boundary == "prepared" {
                    "original"
                } else {
                    "candidate"
                }
            );
            let record: serde_json::Value =
                serde_json::from_slice(&fs::read(root.join(".draft.md.devdoc-recovery.json"))?)?;
            assert_eq!(record["original"], "original");
            assert_eq!(record["candidate"], "candidate");
            assert!(matches!(
                write(&root, "draft.md", "later", &actual),
                Err(WorkspaceError::FileRecoveryRequired)
            ));
        }
        Ok(())
    }

    #[test]
    fn interrupted_save_preserves_both_versions_and_blocks_overwrite() -> Result<(), Box<dyn Error>>
    {
        for boundary in [SaveStage::Prepared, SaveStage::Written] {
            let temp = tempfile::tempdir()?;
            let root = fs::canonicalize(temp.path())?;
            fs::write(root.join("draft.md"), "original")?;
            let outcome = write_with_stage(&root, "draft.md", "candidate", "original", |stage| {
                if std::mem::discriminant(&stage) == std::mem::discriminant(&boundary) {
                    Err(io::Error::other("simulated interruption"))
                } else {
                    Ok(())
                }
            });
            assert!(outcome.is_err());
            let actual = fs::read_to_string(root.join("draft.md"))?;
            assert_eq!(
                actual,
                if matches!(boundary, SaveStage::Prepared) {
                    "original"
                } else {
                    "candidate"
                }
            );
            let record: serde_json::Value =
                serde_json::from_slice(&fs::read(root.join(".draft.md.devdoc-recovery.json"))?)?;
            assert_eq!(record["original"], "original");
            assert_eq!(record["candidate"], "candidate");
            assert!(matches!(
                write(&root, "draft.md", "later", &actual),
                Err(WorkspaceError::FileRecoveryRequired)
            ));
            assert_eq!(fs::read_to_string(root.join("draft.md"))?, actual);
        }
        Ok(())
    }

    #[test]
    fn successful_save_cleans_companion_and_stale_save_creates_none() -> Result<(), Box<dyn Error>>
    {
        let temp = tempfile::tempdir()?;
        let root = fs::canonicalize(temp.path())?;
        fs::write(root.join("draft.md"), "original")?;
        assert!(matches!(
            write(&root, "draft.md", "candidate", "stale"),
            Err(WorkspaceError::FileChanged)
        ));
        assert!(!root.join(".draft.md.devdoc-recovery.json").exists());
        write(&root, "draft.md", "candidate", "original")?;
        assert!(!root.join(".draft.md.devdoc-recovery.json").exists());
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn windows_exclusive_handle_prevents_candidate_replacement() -> Result<(), Box<dyn Error>> {
        use std::os::windows::fs::OpenOptionsExt;
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        fs::write(root.join("draft.md"), "original")?;
        fs::write(root.join("candidate.md"), "candidate")?;
        let held = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(root.join("draft.md"))?;
        assert!(fs::rename(root.join("candidate.md"), root.join("draft.md")).is_err());
        assert!(
            fs::OpenOptions::new()
                .write(true)
                .open(root.join("draft.md"))
                .is_err()
        );
        drop(held);
        assert_eq!(fs::read_to_string(root.join("draft.md"))?, "original");
        Ok(())
    }
}

pub(crate) fn validate_text(
    relative: &str,
    text: &str,
    expected: &str,
) -> Result<(), WorkspaceError> {
    if text.len() as u64 > MAX_BYTES || expected.len() as u64 > MAX_BYTES {
        return Err(WorkspaceError::FileTooLarge);
    }
    if text.contains('\0') || expected.contains('\0') {
        return Err(WorkspaceError::UnsupportedFile);
    }
    let extension = Path::new(relative)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ![
        "md", "markdown", "txt", "text", "json", "sql", "yaml", "yml", "toml", "ini", "xml",
    ]
    .contains(&extension.as_str())
    {
        return Err(WorkspaceError::UnsupportedFile);
    }
    Ok(())
}

/// Resolve an existing parent without requiring the final draft document to exist.
pub(super) fn new_parent(root: &Path, relative: &str) -> Result<PathBuf, WorkspaceError> {
    let relative = super::filesystem::relative_path(relative)?;
    match relative.rsplit_once('/') {
        Some((parent, _)) => target(root, parent),
        None if fs::canonicalize(root)? == root => Ok(root.to_owned()),
        None => Err(WorkspaceError::OutsideWorkspace),
    }
}

/// Persist a recovery candidate before opening an exclusive create-new destination.
pub(crate) fn create(root: &Path, relative: &str, text: &str) -> Result<(), WorkspaceError> {
    validate_text(relative, text, "")?;
    let parent = new_parent(root, relative)?;
    let _guard = super::directory_guard::DirectoryGuard::acquire(root, &parent)?;
    let name = Path::new(relative)
        .file_name()
        .ok_or(WorkspaceError::InvalidPath)?;
    let path = parent.join(name);
    let candidate = parent.join(format!(".{}.devdoc-new", name.to_string_lossy()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&candidate)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                WorkspaceError::FileRecoveryRequired
            } else {
                error.into()
            }
        })?;
    file.write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|_| WorkspaceError::FileSaveUnconfirmed)?;
    drop(file);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let mut destination = match options.open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            fs::remove_file(candidate)?;
            return Err(WorkspaceError::FileChanged);
        }
        Err(error) => {
            return Err(WorkspaceError::IoOperation {
                operation: "create writing document",
                source: error,
            });
        }
    };
    // From this point a failure may leave a partial official file. Retain the complete candidate
    // for recovery and never report success or automatically overwrite that uncertain result.
    destination
        .write_all(text.as_bytes())
        .and_then(|()| destination.sync_all())
        .map_err(|_| WorkspaceError::FileSaveUnconfirmed)?;
    drop(destination);
    fs::remove_file(candidate).map_err(|_| WorkspaceError::FileSaveUnconfirmed)
}

#[cfg(test)]
mod creation_tests {
    use super::*;
    #[test]
    fn creation_is_bounded_and_never_replaces_empty_or_existing_files()
    -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let root = fs::canonicalize(temp.path())?;
        create(&root, "new.md", "# 新文档")?;
        assert_eq!(read(&root, "new.md")?, "# 新文档");
        fs::write(root.join("empty.md"), "")?;
        assert!(matches!(
            create(&root, "empty.md", "replace"),
            Err(WorkspaceError::FileChanged)
        ));
        assert_eq!(read(&root, "empty.md")?, "");
        for path in ["../escape.md", "/escape.md", "nested/../../escape.md"] {
            assert!(create(&root, path, "x").is_err());
        }
        assert!(matches!(
            create(&root, "large.md", &"a".repeat(256 * 1024 + 1)),
            Err(WorkspaceError::FileTooLarge)
        ));
        assert!(matches!(
            create(&root, "null.md", "\0"),
            Err(WorkspaceError::UnsupportedFile)
        ));
        fs::write(root.join(".recover.md.devdoc-new"), "candidate")?;
        assert!(matches!(
            create(&root, "recover.md", "new"),
            Err(WorkspaceError::FileRecoveryRequired)
        ));
        assert!(!root.join("recover.md").exists());
        Ok(())
    }
}

pub(crate) fn main_document(relative: &str) -> bool {
    let name = relative.to_ascii_lowercase();
    !name.contains(['/', '\\'])
        && ["需求文档.md", "技术方案.md"]
            .iter()
            .any(|suffix| name == *suffix || name.ends_with(&format!("-{suffix}")))
}

fn ordinary_path(relative: &str) -> Result<(), WorkspaceError> {
    let normalized = super::filesystem::relative_path(relative)?;
    if normalized != relative || relative.split('/').count() > MAX_DIRECTORY_DEPTH as usize + 1 {
        return Err(WorkspaceError::InvalidPath);
    }
    for part in relative.split('/') {
        let name = part.to_ascii_lowercase();
        let stem = name.split('.').next().unwrap_or_default().trim_end();
        let device = matches!(stem, "con" | "aux" | "nul" | "prn" | "conin$" | "conout$")
            || ["com", "lpt"].iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|suffix| {
                    suffix.chars().count() == 1
                        && suffix
                            .chars()
                            .all(|c| c.is_ascii_digit() || "¹²³".contains(c))
                })
            });
        if device
            || part.starts_with('.')
            || part.contains('~')
            || part.len() > 240
            || main_document(part)
            || matches!(
                name.as_str(),
                "评论.md" | "附件清单.md" | "云效原始数据.json" | "assets" | "attachments"
            )
            || name.ends_with("适用规范.md")
        {
            return Err(WorkspaceError::InvalidPath);
        }
    }
    Ok(())
}

fn available(parent: &Path, name: &str) -> Result<PathBuf, WorkspaceError> {
    ordinary_path(name)?;
    if name.contains('/') {
        return Err(WorkspaceError::InvalidPath);
    }
    for entry in fs::read_dir(parent)? {
        if entry?.file_name().to_string_lossy().to_lowercase() == name.to_lowercase() {
            return Err(WorkspaceError::FileChanged);
        }
    }
    Ok(parent.join(name))
}

pub(crate) fn change_entry(
    root: &Path,
    path: &str,
    change: &crate::documents::EntryChange,
    cancelled: &impl Fn() -> bool,
) -> Result<(), WorkspaceError> {
    use crate::documents::EntryChange as Edit;
    ordinary_path(path)?;
    let parent = new_parent(root, path)?;
    let _guard = super::directory_guard::DirectoryGuard::acquire(root, &parent)?;
    if new_parent(root, path)? != parent || cancelled() {
        return Err(WorkspaceError::Cancelled);
    }
    let leaf = path.rsplit('/').next().ok_or(WorkspaceError::InvalidPath)?;
    if matches!(change, Edit::CreateFile | Edit::CreateFolder) {
        let destination = available(&parent, leaf)?;
        if matches!(change, Edit::CreateFile) {
            return create(root, path, "");
        }
        if path.split('/').count() > MAX_DIRECTORY_DEPTH as usize {
            return Err(WorkspaceError::InvalidPath);
        }
        return Ok(fs::create_dir(destination)?);
    }
    let source = target(root, path)?;
    let before = fs::metadata(&source)?;
    let (rename, expected) = match change {
        Edit::RenameFile { name, expected } => (Some(name), Some(expected)),
        Edit::DeleteFile { expected } => (None, Some(expected)),
        Edit::RenameFolder { name } => (Some(name), None),
        Edit::DeleteFolder => (None, None),
        _ => return Err(WorkspaceError::InvalidPath),
    };
    let destination = rename.map(|name| available(&parent, name)).transpose()?;
    if let Some(text) = expected {
        validate_text(path, text, text)?;
        if let Some(name) = rename {
            validate_text(name, text, text)?;
        }
        if !before.is_file() || read(root, path)? != *text {
            return Err(WorkspaceError::FileChanged);
        }
    } else if !before.is_dir() || fs::read_dir(&source)?.next().is_some() {
        return Err(WorkspaceError::FileChanged);
    }
    if cancelled() {
        return Err(WorkspaceError::Cancelled);
    }
    if target(root, path)? != source || !same(&before, &fs::metadata(&source)?) {
        return Err(WorkspaceError::FileChanged);
    }
    if before.is_dir() {
        // Directory operations are deliberately non-recursive. Never walk or delete new children.
        if let Some(dest) = destination {
            fs::create_dir(dest)?;
        }
        return fs::remove_dir(source).map_err(|_| WorkspaceError::FileSaveUnconfirmed);
    }
    if let Some(dest) = destination {
        // Publish through the same exclusive, recoverable create as a new document.
        // If the original changes during publication retain both entries for reconciliation.
        let next = dest
            .strip_prefix(root)
            .map_err(|_| WorkspaceError::InvalidPath)?
            .to_str()
            .ok_or(WorkspaceError::InvalidPath)?
            .replace('\\', "/");
        let original = expected.ok_or(WorkspaceError::InvalidPath)?;
        create(root, &next, original)?;
        if target(root, path)? != source
            || !same(&before, &fs::metadata(&source)?)
            || read(root, path)? != *original
        {
            return Err(WorkspaceError::FileSaveUnconfirmed);
        }
    }
    fs::remove_file(source).map_err(|_| WorkspaceError::FileSaveUnconfirmed)
}
