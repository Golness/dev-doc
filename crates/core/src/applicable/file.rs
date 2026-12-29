//! The requirement's Markdown sidecar is the only durable selection. Each write
//! compares the exact bytes observed at read time, including a missing file.
use super::{
    Codes, Decision, Error, FileSelection, Selection, WorkspaceLocation, document_files, optional,
    prefix, valid_code,
};
use serde::{Deserialize, Serialize};

const HEADER: &str = "# 适用规范";
const META: &str = "<!-- devdoc-rules-v1 ";
const SECTIONS: [&str; 6] = [
    "## 自动匹配",
    "## 人工补充",
    "## 人工排除",
    "## 待确认新增",
    "## 待确认移除",
    "## 待复核",
];

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Metadata {
    document: Option<String>,
    fingerprint: Option<String>,
    pending: Option<Pending>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pending {
    token: String,
    library: String,
    document: String,
    fingerprint: String,
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn decode(text: &str) -> Result<Selection, Error> {
    let invalid = || Error::InvalidRuleFile;
    let mut lines = text
        .trim_start_matches('\u{feff}')
        .lines()
        .filter(|s| !s.trim().is_empty());
    if lines.next() != Some(HEADER) {
        return Err(invalid());
    }
    let meta: Metadata = serde_json::from_str(
        lines
            .next()
            .and_then(|l| l.strip_prefix(META))
            .and_then(|l| l.strip_suffix(" -->"))
            .ok_or_else(invalid)?,
    )
    .map_err(|_| invalid())?;
    if meta
        .document
        .as_deref()
        .is_some_and(|d| !digest(d) || meta.fingerprint.is_none())
        || meta.fingerprint.as_deref().is_some_and(|d| !digest(d))
    {
        return Err(invalid());
    }
    let mut groups: [Codes; 6] = Default::default();
    let mut n = 0;
    for line in lines {
        if SECTIONS.get(n) == Some(&line) {
            n += 1;
            continue;
        }
        let id = line
            .strip_prefix("- ")
            .filter(|id| valid_code(id))
            .ok_or_else(invalid)?;
        if n == 0 || !groups[n - 1].insert(id.to_owned()) || groups[n - 1].len() > 4096 {
            return Err(invalid());
        }
    }
    let [automatic, added, excluded, add, remove, review] = groups;
    let expected_sections = if meta.pending.is_some() { 6 } else { 3 };
    if n != expected_sections
        || automatic.len() + added.len() + excluded.len() > 4096
        || !automatic.is_disjoint(&added)
        || !excluded.is_disjoint(&added)
        || !excluded.is_disjoint(&automatic)
    {
        return Err(invalid());
    }
    let pending = if let Some(p) = meta.pending {
        if ![&p.token, &p.library, &p.document, &p.fingerprint]
            .iter()
            .all(|v| digest(v))
            || (add.is_empty() && remove.is_empty() && review.is_empty())
            || !remove.is_subset(&automatic)
            || !add.is_disjoint(&automatic)
            || !add.is_disjoint(&added)
            || !add.is_disjoint(&excluded)
            || !review.is_disjoint(&added)
            || !review.is_disjoint(&excluded)
            || !review.is_disjoint(&add)
        {
            return Err(invalid());
        }
        Some(Decision {
            token: p.token,
            library: p.library,
            document: p.document,
            fingerprint: p.fingerprint,
            add: add.into_iter().collect(),
            remove: remove.into_iter().collect(),
            review: review.into_iter().collect(),
        })
    } else {
        None
    };
    Ok(Selection {
        automatic,
        added,
        excluded,
        pending,
        matched_document: meta.document,
        fingerprint: meta.fingerprint,
    })
}

fn encode(s: &Selection) -> Result<String, Error> {
    let meta = Metadata {
        document: s.matched_document.clone(),
        fingerprint: s.fingerprint.clone(),
        pending: s.pending.as_ref().map(|p| Pending {
            token: p.token.clone(),
            library: p.library.clone(),
            document: p.document.clone(),
            fingerprint: p.fingerprint.clone(),
        }),
    };
    let mut text = format!(
        "{HEADER}\n{META}{} -->\n",
        serde_json::to_string(&meta).map_err(|_| Error::InvalidRuleFile)?
    );
    let mut section = |heading: &str, ids: &Codes| {
        text.push('\n');
        text.push_str(heading);
        text.push('\n');
        for id in ids {
            text.push_str("- ");
            text.push_str(id);
            text.push('\n');
        }
    };
    section(SECTIONS[0], &s.automatic);
    section(SECTIONS[1], &s.added);
    section(SECTIONS[2], &s.excluded);
    if let Some(p) = &s.pending {
        for (heading, ids) in SECTIONS[3..].iter().zip([&p.add, &p.remove, &p.review]) {
            section(heading, &ids.iter().cloned().collect());
        }
    }
    // Never publish a malformed or ambiguous decision from the wire.
    decode(&text)?;
    Ok(text)
}

pub struct RuleFile {
    pub selection: Selection,
    original: Option<String>,
    name: String,
    root: std::path::PathBuf,
}

impl RuleFile {
    pub fn exists(&self) -> bool {
        self.original.is_some()
    }
    pub fn save(&self) -> Result<(), Error> {
        let text = encode(&self.selection)?;
        match &self.original {
            Some(original) => document_files::write(&self.root, &self.name, &text, original),
            None => document_files::create(&self.root, &self.name, &text),
        }
    }
}

impl WorkspaceLocation {
    pub fn rule_file(&self, file: &FileSelection<'_>) -> Result<RuleFile, Error> {
        let name = format!("{}适用规范.md", prefix(file.path)?);
        let root = self.resolve_directory_at(file.project_path, file.directory)?;
        let original = optional(&root, &name)?;
        let selection = original
            .as_deref()
            .map(decode)
            .transpose()?
            .unwrap_or_default();
        Ok(RuleFile {
            selection,
            original,
            name,
            root,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_recovers_all_three_choices_and_pending_decision() -> Result<(), Error> {
        let document = "d".repeat(64);
        let fingerprint = "e".repeat(64);
        let original = Selection {
            automatic: ["AAA-1".into()].into(),
            added: ["MAN-2".into()].into(),
            excluded: ["OUT-1".into()].into(),
            fingerprint: Some(fingerprint.clone()),
            matched_document: Some(document.clone()),
            pending: Some(Decision {
                token: "a".repeat(64),
                library: "b".repeat(64),
                document: document.clone(),
                fingerprint,
                add: vec!["AAA-2".into()],
                remove: vec!["AAA-1".into()],
                review: vec!["AAA-3".into()],
            }),
        };
        let text = encode(&original)?;
        let restored = decode(&text.replace('\n', "\r\n"))?;
        assert_eq!(restored, original);
        assert_eq!(restored.selected(), ["AAA-1".into(), "MAN-2".into()].into());
        assert_ne!(
            decode(&text.replace("AAA-3", "AAA-4"))?.revision(&document),
            original.revision(&document)
        );
        for malformed in [
            "- OLD-123\n".to_owned(),
            text.replace("MAN-2", "AAA-1"),
            text.replace("AAA-2", "OUT-1"),
            text.replace("## 自动匹配", "## unknown"),
            format!("{text}\nnot a code"),
            text.replace("MAN-2", "MAN-2\n- MAN-2"),
        ] {
            assert!(matches!(decode(&malformed), Err(Error::InvalidRuleFile)));
        }
        Ok(())
    }

    #[test]
    fn file_is_authoritative_even_without_a_database() -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("docs/demand");
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("需求文档.md"), "Example")?;
        let location = WorkspaceLocation::new(root.path().to_owned(), "docs".into())?;
        let file = FileSelection {
            project_path: "docs",
            directory: "demand",
            path: "需求文档.md",
        };
        let mut first = location.rule_file(&file)?;
        assert!(!first.exists());
        first.selection.added.insert("EX-1".into());
        first.save()?;
        let old = location.rule_file(&file)?;
        assert!(old.exists());
        let mut fresh = location.rule_file(&file)?;
        fresh.selection.added.insert("EX-2".into());
        fresh.save()?;
        assert!(matches!(old.save(), Err(Error::FileChanged)));
        assert_eq!(location.rule_file(&file)?.selection, fresh.selection);
        std::fs::remove_file(dir.join("适用规范.md"))?;
        assert!(!location.rule_file(&file)?.exists());
        Ok(())
    }
}
