//! Read-only development standards. Only a verified current map grants access to a chunk.
pub mod catalog;
pub mod project;
use super::{Failure, ImportError, digest};
use serde::Deserialize;
use std::collections::{BTreeMap, HashSet};

pub const STATE_URI: &str = "viking://resources/development-standards/sync-state.json";
pub const MAP_URI: &str = "viking://resources/development-standards/source-map.json";
pub const ROOT: &str = "viking://resources/development-standards/current";
const MAX_FILES: usize = 1024;
const MAX_CHUNKS: usize = 2048;
const INVALID: ImportError = ImportError::Rejected(Failure::InvalidResponse);

#[derive(Deserialize, PartialEq, Eq)]
pub struct Snapshot {
    target_uri: String,
    source_map_uri: String,
    content_sha256: String,
    source_map_sha256: String,
    registry_sha256: String,
    files_verified: usize,
}

#[derive(Deserialize)]
struct Mapping {
    files: BTreeMap<String, String>,
    verification: Verification,
    registry_sha256: String,
}
#[derive(Deserialize)]
struct Verification {
    uri_map: BTreeMap<String, Parts>,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Parts {
    One(String),
    Many(Vec<String>),
}

fn sha(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

fn safe_path(path: &str) -> bool {
    path.len() <= 4096
        && !path.contains(['\\', ':', '?', '#', '%', '$', '{', '}'])
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && part.trim() == part)
}

impl Snapshot {
    /// Reject an incomplete publication even when the previous mapping is still readable.
    pub fn parse(text: &str) -> Result<Self, ImportError> {
        let value: serde_json::Value = serde_json::from_str(text)
            .map_err(|err| Failure::InvalidResponse.with_source("standards state", err))?;
        match value["status"].as_str() {
            Some("ready") => {}
            Some(_) => return Err(ImportError::Rejected(Failure::NotReady)),
            None => return Err(INVALID),
        }
        let state: Self = serde_json::from_value(value)
            .map_err(|err| Failure::InvalidResponse.with_source("standards metadata", err))?;
        if state.target_uri != ROOT
            || state.source_map_uri != MAP_URI
            || !sha(&state.content_sha256)
            || !sha(&state.source_map_sha256)
            || !sha(&state.registry_sha256)
            || !(1..=MAX_FILES).contains(&state.files_verified)
        {
            return Err(INVALID);
        }
        Ok(state)
    }

    pub fn revision(&self) -> &str {
        &self.source_map_sha256
    }

    /// Check the exact mapping bytes, then bind each URI to its logical Markdown file.
    /// Original file digests are not chunk digests: ingestion rewrites Markdown.
    pub fn chunks(&self, text: &str) -> Result<Vec<(String, String)>, ImportError> {
        if digest(text) != self.source_map_sha256 {
            return Err(ImportError::Rejected(Failure::Conflict));
        }
        let map: Mapping = serde_json::from_str(text)
            .map_err(|err| Failure::InvalidResponse.with_source("standards mapping", err))?;
        if map.registry_sha256 != self.registry_sha256
            || map.files.len() != self.files_verified
            || map.verification.uri_map.len() != map.files.len()
        {
            return Err(INVALID);
        }
        let mut chunks = Vec::new();
        let mut seen = HashSet::new();
        for (path, parts) in map.verification.uri_map {
            let stem = path.strip_suffix(".md").ok_or(INVALID)?;
            let parts = match parts {
                Parts::One(uri) => vec![uri],
                Parts::Many(uris) => uris,
            };
            if !safe_path(&path)
                || !map.files.get(&path).is_some_and(|h| sha(h))
                || parts.is_empty()
            {
                return Err(INVALID);
            }
            if parts.len() > MAX_CHUNKS.saturating_sub(chunks.len()) {
                return Err(ImportError::Rejected(Failure::ResponseTooLarge));
            }
            let prefix = format!("{stem}/");
            for uri in parts {
                let relative = uri
                    .strip_prefix(ROOT)
                    .and_then(|s| s.strip_prefix('/'))
                    .ok_or(INVALID)?;
                if !safe_path(relative)
                    || !relative.ends_with(".md")
                    || (relative != path && !relative.starts_with(&prefix))
                    || !seen.insert(uri.clone())
                {
                    return Err(INVALID);
                }
                chunks.push((path.clone(), uri));
            }
        }
        Ok(chunks)
    }
}

/// Ingestion may sort rule chunks by filename. The previous chunk ends with the
/// next rule's anchor. Plain continuations (including tables) keep map order.
pub fn assemble(mut parts: Vec<String>) -> Result<String, ImportError> {
    if parts.is_empty() || parts.iter().any(|s| s.trim().is_empty()) {
        return Err(INVALID);
    }
    if parts.len() == 1 {
        return parts.pop().ok_or(INVALID);
    }
    if let Some(first) = parts
        .iter()
        .position(|s| s.trim_start().starts_with("---\n{"))
        .or_else(|| parts.iter().position(|s| s.trim_start().starts_with("# ")))
    {
        parts[..=first].rotate_right(1);
    }
    let mut text = String::new();
    while !parts.is_empty() {
        let next = text
            .trim_end()
            .lines()
            .next_back()
            .and_then(|line| line.strip_prefix("<a id=\""))
            .and_then(|s| s.strip_suffix("\"></a>"));
        let index = if let Some(id) = next {
            parts
                .iter()
                .position(|s| {
                    s.trim_start()
                        .strip_prefix("## ")
                        .and_then(|heading| heading.split_whitespace().next())
                        .is_some_and(|code| code.eq_ignore_ascii_case(id))
                })
                .ok_or(INVALID)?
        } else {
            0
        };
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(parts.remove(index).trim());
    }
    Ok(text)
}
