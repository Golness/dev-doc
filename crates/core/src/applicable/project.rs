//! Only a standalone, unambiguous workspace declaration can override repository identity.
use super::{Error, Path, optional};
use crate::adapters::git::Git;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Identity {
    Declared(String),
    Names {
        git: Option<String>,
        directory: Option<String>,
    },
    Invalid,
    Duplicate,
    Unreadable,
}

pub(crate) fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 255
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn declaration(text: &str) -> Option<Identity> {
    let mut fence = None;
    let mut comment = false;
    let mut found = None;
    for raw in text.trim_start_matches('\u{feff}').lines() {
        let line = raw.trim_start();
        if let Some((marker, size)) = fence {
            if line.trim_end().len() >= size && line.trim_end().chars().all(|c| c == marker) {
                fence = None;
            }
            continue;
        }
        if !comment && let Some(marker @ ('`' | '~')) = line.chars().next() {
            let size = line.chars().take_while(|&c| c == marker).count();
            if size >= 3 {
                fence = Some((marker, size));
                continue;
            }
        }
        let mut rest = line;
        let mut commented = comment;
        while let Some((_, tail)) = rest.split_once(if comment { "-->" } else { "<!--" }) {
            comment = !comment;
            commented = true;
            rest = tail;
        }
        if commented || raw.starts_with("    ") || raw.starts_with('\t') {
            continue;
        }
        let Some(tail) = line.strip_prefix("standards-project") else {
            continue;
        };
        if tail.starts_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')) {
            continue;
        }
        if found.is_some() {
            return Some(Identity::Duplicate);
        }
        found = Some(match tail.strip_prefix(':').map(str::trim) {
            Some(id) if valid_name(id) => Identity::Declared(id.to_owned()),
            _ => Identity::Invalid,
        });
    }
    found
}

pub(crate) fn identify(root: &Path, cancelled: &impl Fn() -> bool) -> Result<Identity, Error> {
    let file = match optional(root, "AGENTS.md") {
        Ok(file) => file,
        Err(_) => return Ok(Identity::Unreadable),
    };
    if let Some(identity) = file.as_deref().and_then(declaration) {
        return Ok(identity);
    }
    let directory = root
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| valid_name(s))
        .map(str::to_owned);
    let git = if root.join(".git").exists() {
        match (Git { cancelled }).repository_name(root) {
            Ok(name) => name.filter(|s| valid_name(s)),
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            Err(_) => return Ok(Identity::Unreadable),
        }
    } else {
        None
    };
    Ok(Identity::Names { git, directory })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_standalone_identity_counts() {
        let examples = "rust/REQUIRED.md A-1\n> standards-project: a\n- standards-project: b\n    standards-project: c\n<!--\nstandards-project: d\n-->\n~~~~\nstandards-project: e\n~~~~\n```md\nstandards-project: f\n```";
        assert_eq!(declaration(examples), None);
        let good = format!("{examples}\nstandards-project: demo_a-1");
        assert_eq!(
            declaration(&good),
            Some(Identity::Declared("demo_a-1".into()))
        );
        assert_eq!(
            declaration(&format!("{good}\nstandards-project: demo_a-1")),
            Some(Identity::Duplicate)
        );
        for bad in [
            "standards-project:",
            "standards-project: ../a",
            "standards-project：a",
            "standards-project: x y",
        ] {
            assert_eq!(declaration(bad), Some(Identity::Invalid));
        }
    }
}
