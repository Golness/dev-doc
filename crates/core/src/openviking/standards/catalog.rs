//! A missing match is not evidence of retirement. Only a complete, cross-checked
//! directory can establish absence. Ambiguous sections remain unverified.
use crate::applicable::{Catalog, Codes, valid_code};
use std::collections::BTreeMap;

fn status(body: &str) -> Option<bool> {
    let body = body.trim();
    let body = if let Some(tagged) = body.strip_prefix("```rule-meta\n") {
        let (metadata, obligation) = tagged.split_once("\n```")?;
        if !serde_json::from_str::<serde_json::Value>(metadata)
            .ok()?
            .is_object()
        {
            return None;
        }
        obligation.trim()
    } else {
        body
    };
    let first = body.lines().next()?.trim_start_matches('*');
    if first.starts_with("<a ") {
        return None;
    }
    let Some(value) = first
        .strip_prefix("状态：")
        .or_else(|| first.strip_prefix("规则状态："))
    else {
        return Some(true);
    };
    match value
        .trim()
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()?
    {
        "active" => Some(true),
        "retired" | "superseded" => Some(false),
        _ => None,
    }
}

pub fn classify<'a>(map: &str, files: impl Iterator<Item = (&'a str, &'a str)>) -> Option<Catalog> {
    classify_topics(map, files, false).map(|(catalog, _)| catalog)
}

/// Validate the entire index and URI bindings. Only unopened topics may defer body checks.
pub fn classify_topics<'a>(
    map: &str,
    files: impl Iterator<Item = (&'a str, &'a str)>,
    scoped: bool,
) -> Option<(Catalog, Codes)> {
    let mut loaded = std::collections::BTreeSet::new();
    let mut deferred = Codes::new();
    let mapping: serde_json::Value = serde_json::from_str(map).ok()?;
    let verification = &mapping["verification"];
    let rules = verification["rule_uri_map"].as_object()?;
    let known: Codes = rules.keys().cloned().collect();
    if known.is_empty() || known.len() > 4096 || known.iter().any(|id| !valid_code(id)) {
        return None;
    }
    let mut index = BTreeMap::new();
    let mut sections = BTreeMap::new();
    let mut complete = verification["rules_mapped"].as_u64() == Some(known.len() as u64);
    for (path, text) in files {
        loaded.insert(path);
        if path == "RULES.md" {
            for line in text.lines() {
                if let Some((id, link)) = line.strip_prefix("| [").and_then(|s| s.split_once("]("))
                    && let Some((source, _)) = link.split_once('#')
                {
                    complete &= index.insert(id, source).is_none();
                }
            }
            continue;
        }
        for section in text
            .split("\n## ")
            .skip(usize::from(!text.starts_with("## ")))
        {
            let Some((header, body)) = section.trim_start_matches("## ").split_once('\n') else {
                continue;
            };
            let Some((id, title)) = header.split_once(' ') else {
                continue;
            };
            if !valid_code(id) {
                continue;
            }
            if title.trim().is_empty()
                || !known.contains(id)
                || sections.insert(id, (path, status(body))).is_some()
            {
                sections.insert(id, (path, None));
                complete = false;
            }
        }
    }
    complete &= index.len() == known.len() && (scoped || sections.len() == known.len());
    let mut result = Catalog {
        known,
        active: Codes::new(),
        invalid: Codes::new(),
        complete,
    };
    for id in &result.known {
        let Some(path) = index.get(id.as_str()) else {
            result.complete = false;
            continue;
        };
        if !rules[id].as_array().is_some_and(|uris| {
            !uris.is_empty()
                && uris.iter().all(|uri| {
                    let Some(value) = uri.as_str() else {
                        return false;
                    };
                    verification["uri_map"][path].as_str() == Some(value)
                        || verification["uri_map"][path]
                            .as_array()
                            .is_some_and(|list| list.contains(uri))
                })
        }) {
            result.complete = false;
            continue;
        }
        if scoped && !loaded.contains(path) && !sections.contains_key(id.as_str()) {
            deferred.insert(id.clone());
            continue;
        }
        let Some((source, Some(active))) = sections.get(id.as_str()) else {
            result.complete = false;
            continue;
        };
        if source != path {
            result.complete = false;
            continue;
        }
        if *active {
            result.active.insert(id.clone());
        } else {
            result.invalid.insert(id.clone());
        }
    }
    Some((result, deferred))
}

#[cfg(test)]
mod tests {
    use super::status;

    #[test]
    fn metadata_does_not_hide_retired_or_missing_obligations() {
        let header = "```rule-meta\n{}\n```\n\n";
        assert_eq!(status(&format!("{header}状态：superseded。")), Some(false));
        assert_eq!(status(header), None);
        assert_eq!(status(&format!("{header}Read the contract")), Some(true));
    }
}
