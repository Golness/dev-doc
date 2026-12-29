//! Content-addressed raster attachments beside the selected Markdown document.

use super::{directory_guard::DirectoryGuard, document_files};
use crate::workspace::WorkspaceError;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const ASSETS: &str = "assets";
const IMAGES: &str = "images";
const ATTACHMENTS: &str = "attachments";
const CONTENT_HASH_HEX_LENGTH: usize = 64;
const MAX_BYTES: usize = 8_000_000;

fn invalid() -> WorkspaceError {
    WorkspaceError::ImageInvalid
}

fn format(bytes: &[u8]) -> Result<(&'static str, &'static str), WorkspaceError> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok(("png", "image/png"))
    } else if bytes.starts_with(b"\xff\xd8\xff") && bytes.ends_with(b"\xff\xd9") {
        Ok(("jpg", "image/jpeg"))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Ok(("gif", "image/gif"))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Ok(("webp", "image/webp"))
    } else {
        Err(invalid())
    }
}

fn parent(root: &Path, document: &str) -> Result<PathBuf, WorkspaceError> {
    let ext = Path::new(document)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("");
    if !["md", "markdown"].contains(&ext.to_ascii_lowercase().as_str()) {
        return Err(invalid());
    }
    // Reuse the text-file boundary, including reparse checks and the document read budget.
    match document_files::read(root, document) {
        Ok(_) => (),
        Err(WorkspaceError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
            return document_files::new_parent(root, document);
        }
        Err(error) => return Err(error),
    }
    let file = document_files::target(root, document)?;
    file.parent().map(Path::to_owned).ok_or_else(invalid)
}

fn bytes(root: &Path, relative: &str) -> Result<Vec<u8>, WorkspaceError> {
    let path = document_files::target(root, relative)?;
    let parent = path.parent().ok_or_else(invalid)?;
    let _guard = DirectoryGuard::acquire(root, parent)?;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1);
    }
    let file = options.open(&path)?;
    if !file.metadata()?.is_file() {
        return Err(invalid());
    }
    let mut result = Vec::new();
    (&file)
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut result)?;
    if result.len() > MAX_BYTES {
        return Err(WorkspaceError::ImageTooLarge);
    }
    if document_files::target(root, relative)? != path {
        return Err(WorkspaceError::OutsideWorkspace);
    }
    Ok(result)
}

/// Persist immutable bytes before returning a relative Markdown reference. No document is edited.
/// A cancelled caller may leave an unreferenced attachment; retries reuse the same content hash.
pub(crate) fn put(root: &Path, document: &str, encoded: &str) -> Result<String, WorkspaceError> {
    store(root, document, encoded, None)
}

pub(crate) fn store(
    root: &Path,
    document: &str,
    encoded: &str,
    attachment: Option<&str>,
) -> Result<String, WorkspaceError> {
    if encoded.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err(WorkspaceError::ImageTooLarge);
    }
    let data = STANDARD.decode(encoded).map_err(|_| invalid())?;
    if data.is_empty() || STANDARD.encode(&data) != encoded {
        return Err(invalid());
    }
    if data.len() > MAX_BYTES {
        return Err(WorkspaceError::ImageTooLarge);
    }
    let (folder_name, ext) = if let Some(ext) = attachment {
        if !matches!(
            ext,
            "pdf"
                | "doc"
                | "docx"
                | "xls"
                | "xlsx"
                | "ppt"
                | "pptx"
                | "zip"
                | "rar"
                | "7z"
                | "txt"
                | "csv"
                | "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "bin"
                | "mp4"
                | "json"
        ) {
            return Err(WorkspaceError::InvalidPath);
        }
        (ATTACHMENTS, ext)
    } else {
        (IMAGES, format(&data)?.0)
    };
    let parent = parent(root, document)?;
    let _parent = DirectoryGuard::acquire(root, &parent)?;
    let mut folder = parent;
    let mut guards = Vec::new();
    for part in [ASSETS, folder_name] {
        folder.push(part);
        match fs::create_dir(&folder) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
        guards.push(DirectoryGuard::acquire(root, &folder)?);
    }
    let name = format!("{:x}.{ext}", Sha256::digest(&data));
    let path = folder.join(&name);
    let relative = path
        .strip_prefix(root)
        .map_err(|_| WorkspaceError::OutsideWorkspace)?
        .to_string_lossy()
        .replace('\\', "/");
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    match options.open(&path) {
        Ok(mut file) => {
            // Keep directory pins and the exclusive handle through sync. Readers verify the hash;
            // a partial file after interruption is retained as a conflict, never silently replaced.
            file.write_all(&data)
                .and_then(|()| file.sync_all())
                .map_err(|_| WorkspaceError::ImageSaveUnconfirmed)?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if bytes(root, &relative)? != data {
                return Err(WorkspaceError::ImageConflict);
            }
        }
        Err(e) => return Err(e.into()),
    }
    Ok(format!("{ASSETS}/{folder_name}/{name}"))
}

pub(crate) fn read(
    root: &Path,
    document: &str,
    source: &str,
) -> Result<(String, String), WorkspaceError> {
    let name = source
        .strip_prefix(&format!("{ASSETS}/{IMAGES}/"))
        .ok_or_else(invalid)?;
    let (hash, ext) = name.split_once('.').ok_or_else(invalid)?;
    if hash.len() != CONTENT_HASH_HEX_LENGTH
        || !hash
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
        || !["png", "jpg", "gif", "webp"].contains(&ext)
    {
        return Err(invalid());
    }
    let parent = parent(root, document)?;
    let path = parent.join(ASSETS).join(IMAGES).join(name);
    let relative = path
        .strip_prefix(root)
        .map_err(|_| WorkspaceError::OutsideWorkspace)?
        .to_string_lossy()
        .replace('\\', "/");
    let data = bytes(root, &relative)?;
    let (actual_ext, mime) = format(&data)?;
    if actual_ext != ext || format!("{:x}", Sha256::digest(&data)) != hash {
        return Err(WorkspaceError::ImageConflict);
    }
    Ok((STANDARD.encode(data), mime.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachments_are_durable_reusable_and_confined() -> Result<(), Box<dyn std::error::Error>> {
        let samples: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/files-contract.json"
        ))?;
        let encoded = samples["image"]["base64"].as_str().ok_or("missing image")?;
        let temp = tempfile::tempdir()?;
        let root = fs::canonicalize(temp.path())?;
        let draft_source = put(&root, "new-draft.md", encoded)?;
        assert!(!root.join("new-draft.md").exists());
        assert_eq!(read(&root, "new-draft.md", &draft_source)?.0, encoded);
        fs::write(root.join("draft.md"), "# Draft")?;
        let source = put(&root, "draft.md", encoded).map_err(|e| format!("first store: {e:?}"))?;
        assert_eq!(source, samples["imageStored"]["source"]);
        assert_eq!(
            put(&root, "draft.md", encoded).map_err(|e| format!("reused store: {e:?}"))?,
            source
        );
        assert_eq!(
            read(&root, "draft.md", &source)?,
            (encoded.to_owned(), "image/png".to_owned())
        );
        assert!(read(&root, "draft.md", "../outside.png").is_err());
        assert!(put(&root, "../outside.md", encoded).is_err());
        assert!(put(&root, "draft.md", &STANDARD.encode(b"<svg/>".as_slice())).is_err());
        assert!(matches!(
            put(
                &root,
                "draft.md",
                &"x".repeat(MAX_BYTES.div_ceil(3) * 4 + 1)
            ),
            Err(WorkspaceError::ImageTooLarge)
        ));
        fs::write(root.join(&source), "corrupt")?;
        assert!(matches!(
            put(&root, "draft.md", encoded),
            Err(WorkspaceError::ImageConflict)
        ));
        assert_eq!(fs::read_to_string(root.join(&source))?, "corrupt");
        Ok(())
    }
}
