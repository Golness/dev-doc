//! Shared branch identity, formatting and document matching rules.
use crate::{
    adapters::filesystem,
    workspace::{WorkspaceError, WorkspaceSnapshot},
};

const MAX_SEGMENT_BYTES: usize = 180;
const MIN_BRANCH_YEAR: u32 = 1970;

/// Branch purpose is independent of document identity and directory layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BranchKind {
    Feature,
    Hotfix,
}

impl BranchKind {
    pub fn prefix(self) -> &'static str {
        match self {
            Self::Feature => "feature",
            Self::Hotfix => "hotfix",
        }
    }
}

/// Document identity extracted from a supported branch name.
#[derive(Debug, Clone)]
pub struct Identity {
    pub branch_kind: Option<BranchKind>,
    /// Absent for legacy branches that encode only a date and title.
    pub developer: Option<String>,
    /// Normalized calendar date in YYYY-MM-DD format.
    pub date: String,
    pub title: String,
}
// Keep directory names portable, including Windows device names with extensions.
pub(crate) fn segment(value: &str) -> Result<(), WorkspaceError> {
    let stem = value
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if value.starts_with('.')
        || value.len() > MAX_SEGMENT_BYTES
        || value.trim() != value
        || value.contains('/')
        || value.contains('\\')
        || [
            "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
            "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        ]
        .contains(&stem.as_str())
    {
        return Err(WorkspaceError::InvalidPath);
    }
    filesystem::relative_path(value)?;
    Ok(())
}

pub(crate) fn valid_date(value: &str) -> bool {
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_digit() || byte == b'-')
    {
        return false;
    }
    let parts: Vec<_> = value.split('-').collect();
    if parts.len() != 3 || parts[0].len() != 4 || parts[1].len() != 2 || parts[2].len() != 2 {
        return false;
    }
    let (Ok(year), Ok(month), Ok(day)) = (
        parts[0].parse::<u32>(),
        parts[1].parse::<u32>(),
        parts[2].parse::<u32>(),
    ) else {
        return false;
    };
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        _ => 0,
    };
    year >= MIN_BRANCH_YEAR && day > 0 && day <= days
}

fn dated(value: &str) -> Option<(String, String)> {
    let bytes = value.as_bytes();
    let (date, title) =
        if bytes.get(10) == Some(&b'-') && value.is_char_boundary(10) && value.is_char_boundary(11)
        {
            (value[..10].to_owned(), value[11..].to_owned())
        } else if bytes.get(8).is_some_and(|b| *b == b'-' || *b == b'_')
            && bytes[..8].iter().all(u8::is_ascii_digit)
        {
            (
                format!("{}-{}-{}", &value[..4], &value[4..6], &value[6..8]),
                value[9..].to_owned(),
            )
        } else {
            return None;
        };
    (valid_date(&date) && segment(&title).is_ok()).then_some((date, title))
}

/// Parse a supported branch prefix, optional developer and dated title.
///
/// Accepts YYYY-MM-DD-title and legacy YYYYMMDD-title or YYYYMMDD_title dates.
/// Developer prefixes use a slash or a legacy hyphen. Unsupported names return None.
pub fn branch_identity(value: &str) -> Option<Identity> {
    let (branch_kind, value) = [BranchKind::Feature, BranchKind::Hotfix]
        .into_iter()
        .find_map(|kind| {
            value
                .strip_prefix(&format!("{}/", kind.prefix()))
                .map(|rest| (Some(kind), rest))
        })
        .unwrap_or((None, value));
    if let Some((date, title)) = dated(value) {
        return Some(Identity {
            branch_kind,
            developer: None,
            date,
            title,
        });
    }
    let (developer, rest) = if let Some(parts) = value.split_once('/') {
        parts
    } else {
        let index = value.find('-')?;
        (&value[..index], &value[index + 1..])
    };
    segment(developer).ok()?;
    let (date, title) = dated(rest)?;
    Some(Identity {
        branch_kind,
        developer: Some(developer.to_owned()),
        date,
        title,
    })
}

/// Build a typed branch from already validated developer and date.
///
/// Whitespace becomes a hyphen; only ASCII alphanumerics, CJK ideographs, - and _ survive.
/// This formatter does not validate Git ref syntax or guarantee a nonempty slug.
pub fn branch_name(kind: BranchKind, developer: &str, date: &str, title: &str) -> String {
    format!(
        "{}/{developer}/{date}-{}",
        kind.prefix(),
        branch_slug(title)
    )
}

/// Normalize titles identically for branch creation and directory matching.
pub fn branch_slug(title: &str) -> String {
    title
        .chars()
        .filter_map(|ch| {
            if ch.is_whitespace() {
                Some('-')
            } else if ch.is_ascii_alphanumeric()
                || ('\u{4e00}'..='\u{9fff}').contains(&ch)
                || ch == '-'
                || ch == '_'
            {
                Some(ch)
            } else {
                None
            }
        })
        .collect()
}

/// Resolve candidate directories using exact identity, platform case folding, then slug equivalence.
pub fn matching_directories(snapshot: &WorkspaceSnapshot, identity: &Identity) -> Vec<String> {
    let wanted = format!("{}-{}", identity.date, identity.title);
    let expected = identity
        .developer
        .as_ref()
        .map(|developer| format!("{developer}/{wanted}"));
    let matches = |fold: bool| {
        snapshot
            .directories
            .iter()
            .filter(|entry| !entry.path.starts_with("trace:"))
            .filter(|entry| {
                let actual = expected
                    .as_ref()
                    .map_or(entry.name.as_str(), |_| entry.path.as_str());
                let expected = expected.as_deref().unwrap_or(&wanted);
                actual == expected || (fold && actual.to_lowercase() == expected.to_lowercase())
            })
            .map(|entry| entry.path.clone())
            .collect::<Vec<_>>()
    };
    // Prefer exact identity, then platform case folding, then legacy date/slug equivalence.
    // An identity without a developer may match several owners and must remain ambiguous.
    let mut results = matches(false);
    if results.is_empty() && cfg!(windows) {
        results = matches(true);
    }
    if results.is_empty() {
        results = snapshot
            .directories
            .iter()
            .filter(|entry| !entry.path.starts_with("trace:"))
            .filter(|entry| {
                let (developer, name) = entry
                    .path
                    .split_once('/')
                    .map_or((None, entry.path.as_str()), |(developer, name)| {
                        (Some(developer), name)
                    });
                if let Some(expected) = &identity.developer {
                    let Some(actual) = developer else {
                        return false;
                    };
                    if actual != expected
                        && !(cfg!(windows) && actual.to_lowercase() == expected.to_lowercase())
                    {
                        return false;
                    }
                }
                let Some((date, title)) = dated(name) else {
                    return false;
                };
                date == identity.date && branch_slug(&title) == branch_slug(&identity.title)
            })
            .map(|entry| entry.path.clone())
            .collect();
    }
    results
}
