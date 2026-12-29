//! Requirement-scoped rule references. Rule text never enters the persistence boundary.
mod file;
mod presentation;
pub use file::RuleFile;
pub mod project;
use crate::{
    adapters::document_files,
    documents::FileSelection,
    workspace::{WorkspaceError as Error, WorkspaceLocation},
};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, path::Path};

pub type Codes = BTreeSet<String>;

pub fn valid_code(code: &str) -> bool {
    code.len() <= 96
        && code.split_once('-').is_some()
        && code.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        && code.split('-').all(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        })
        && code
            .rsplit('-')
            .next()
            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_digit()))
}

/// A pending decision contains IDs and version stamps only. No model response is persisted.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    pub token: String,
    pub library: String,
    pub fingerprint: String,
    pub document: String,
    pub add: Vec<String>,
    pub remove: Vec<String>,
    pub review: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub enum Verification {
    Missing,
    Stale,
    Pending,
    Verified,
}

#[derive(Default, Debug, PartialEq, Clone)]
pub struct Selection {
    pub fingerprint: Option<String>,
    pub matched_document: Option<String>,
    pub pending: Option<Decision>,
    pub automatic: Codes,
    pub added: Codes,
    pub excluded: Codes,
}

pub struct Input {
    pub requirement: String,
    pub design: String,
    pub identity: project::Identity,
    pub revision: String,
}

pub struct Catalog {
    pub active: Codes,
    pub invalid: Codes,
    pub known: Codes,
    pub complete: bool,
}

impl Catalog {
    fn retired(&self, id: &str) -> bool {
        self.invalid.contains(id) || (self.complete && !self.known.contains(id))
    }
}

pub enum Change {
    Parse(Codes),
    Add(Codes),
    Remove(Codes),
    Clean(Codes),
}

impl Selection {
    pub fn verification(&self, document: &str) -> Verification {
        if let Some(decision) = &self.pending {
            return if decision.document == document {
                Verification::Pending
            } else {
                Verification::Stale
            };
        }
        if self.fingerprint.is_some() && self.matched_document.as_deref() == Some(document) {
            Verification::Verified
        } else if self.fingerprint.is_none() && self.automatic.is_empty() {
            Verification::Missing
        } else {
            Verification::Stale
        }
    }

    /// A new proposal invalidates all earlier decisions, including identical replays.
    pub fn record_analysis(
        &mut self,
        document: &str,
        fingerprint: Option<String>,
        next: Codes,
        pending: Option<Decision>,
        catalog: &Catalog,
    ) -> Result<(), Error> {
        fn digest(s: &str) -> bool {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        }
        if fingerprint.as_deref().is_some_and(|v| !digest(v)) || !catalog.complete {
            return Err(Error::UnsupportedFile);
        }
        let mut candidate = self.clone();
        candidate.apply(&Change::Parse(next), catalog)?;
        if let Some(p) = &pending {
            let before = self.selected();
            let after = candidate.selected();
            let add: Codes = p.add.iter().cloned().collect();
            let remove: Codes = p.remove.iter().cloned().collect();
            if p.document != document
                || Some(&p.fingerprint) != fingerprint.as_ref()
                || !digest(&p.token)
                || !digest(&p.library)
                || p.add.len() != add.len()
                || p.remove.len() != remove.len()
                || p.review.len() > 4096
                || p.review
                    .iter()
                    .any(|id| !catalog.active.contains(id) || !valid_code(id))
            {
                return Err(Error::FileChanged);
            }
            if !add.is_empty() || !remove.is_empty() {
                if add != &after - &before || remove != &before - &after {
                    return Err(Error::FileChanged);
                }
                self.pending = pending;
                return Ok(());
            }
            if p.review.is_empty() {
                return Err(Error::FileChanged);
            }
        }
        candidate.matched_document = fingerprint.as_ref().map(|_| document.to_owned());
        candidate.fingerprint = fingerprint;
        candidate.pending = pending;
        *self = candidate;
        Ok(())
    }

    /// Reject delayed writes if a user or another run has changed this selection.
    pub fn revision(&self, document: &str) -> String {
        let mut digest = Sha256::new();
        digest.update(document);
        if let Some(version) = &self.fingerprint {
            digest.update(version);
        }
        // Include the last match and all proposed changes, even if the active IDs did not change.
        if let Some(matched) = &self.matched_document {
            digest.update([1]);
            digest.update(matched);
        }
        if let Some(pending) = &self.pending {
            digest.update([2]);
            for part in [
                &pending.token,
                &pending.library,
                &pending.document,
                &pending.fingerprint,
            ] {
                digest.update(part.as_bytes());
            }
            for group in [&pending.add, &pending.remove, &pending.review] {
                digest.update([1]);
                for id in group.iter().collect::<BTreeSet<_>>() {
                    digest.update(id);
                    digest.update([0]);
                }
            }
        }
        for group in [&self.automatic, &self.added, &self.excluded] {
            digest.update([0]);
            for id in group {
                digest.update(id);
                digest.update([0]);
            }
        }
        format!("{:x}", digest.finalize())
    }

    pub fn selected(&self) -> Codes {
        self.automatic
            .union(&self.added)
            .filter(|id| !self.excluded.contains(*id))
            .cloned()
            .collect()
    }

    pub fn apply(&mut self, change: &Change, catalog: &Catalog) -> Result<(), Error> {
        match change {
            Change::Parse(ids) | Change::Add(ids) => {
                if !ids.is_subset(&catalog.active) || ids.iter().any(|id| !valid_code(id)) {
                    return Err(Error::FileChanged);
                }
                if matches!(change, Change::Parse(_)) {
                    // Keep unverified and retired references visible until an explicit decision.
                    self.automatic.retain(|id| !catalog.active.contains(id));
                    self.automatic.extend(
                        ids.iter()
                            .filter(|id| !self.added.contains(*id) && !self.excluded.contains(*id))
                            .cloned(),
                    );
                } else {
                    self.excluded.retain(|id| !ids.contains(id));
                    self.automatic.retain(|id| !ids.contains(id));
                    self.added.extend(ids.iter().cloned());
                }
            }
            Change::Remove(ids) | Change::Clean(ids) => {
                for id in ids.intersection(&self.selected()) {
                    if matches!(change, Change::Clean(_)) {
                        if !catalog.retired(id) {
                            continue;
                        }
                    } else {
                        if !catalog.active.contains(id) {
                            return Err(Error::FileChanged);
                        }
                        self.excluded.insert(id.clone());
                    }
                    self.automatic.remove(id);
                    self.added.remove(id);
                }
            }
        }
        if matches!(
            change,
            Change::Add(_) | Change::Remove(_) | Change::Clean(_)
        ) && self.pending.take().is_some()
        {
            // A manual edit invalidates the proposed delta, never acknowledge it implicitly.
            self.matched_document = None;
        }
        if self.automatic.len() + self.added.len() + self.excluded.len() > 4096 {
            return Err(Error::BudgetExceeded);
        }
        Ok(())
    }
}

fn optional(root: &Path, path: &str) -> Result<Option<String>, Error> {
    match std::fs::symlink_metadata(root.join(path)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(_) => document_files::read(root, path).map(Some),
    }
}

fn prefix(path: &str) -> Result<&str, Error> {
    path.strip_suffix("需求文档.md")
        .filter(|s| (s.is_empty() || s.ends_with('-')) && !s.contains(['/', '\\', ':']))
        .ok_or(Error::InvalidPath)
}

impl WorkspaceLocation {
    pub fn saved_requirement_key(
        &self,
        id: &str,
        directory: &str,
        path: &str,
    ) -> Result<String, Error> {
        if let Some(name) = path.strip_suffix("技术方案.md") {
            return self.requirement_key(id, directory, &format!("{name}需求文档.md"));
        }
        self.requirement_key(id, directory, path)
    }

    /// Build the same identity after a verified requirement write and during rule selection.
    pub fn requirement_key(&self, id: &str, directory: &str, path: &str) -> Result<String, Error> {
        prefix(path)?;
        let root = self.root.to_str().ok_or(Error::InvalidPath)?;
        serde_json::to_string(&(id, root, &self.project_path, directory, path))
            .map_err(|_| Error::InvalidPath)
    }

    pub(crate) fn rule_matches(
        &self,
        file: &FileSelection<'_>,
        document: &str,
        revision: &str,
    ) -> Result<bool, Error> {
        let input = self.rule_input(file, &|| false)?;
        let file = self.rule_file(file)?;
        Ok(file.exists()
            && input.revision == document
            && file.selection.verification(document) == Verification::Verified
            && file.selection.revision(document) == revision)
    }

    pub fn rule_input(
        &self,
        file: &FileSelection<'_>,
        cancelled: &impl Fn() -> bool,
    ) -> Result<Input, Error> {
        self.rule_input_for(file, project::identify(&self.root, cancelled)?)
    }

    pub(crate) fn rule_input_for(
        &self,
        file: &FileSelection<'_>,
        identity: project::Identity,
    ) -> Result<Input, Error> {
        let name = prefix(file.path)?;
        let dir = self.resolve_directory_at(file.project_path, file.directory)?;
        let requirement = document_files::read(&dir, file.path)?;
        let design = optional(&dir, &format!("{name}技术方案.md"))?.unwrap_or_default();
        let mut digest = Sha256::new();
        let identity_key = format!("{identity:?}");
        // The file travels with the demand. Workspace paths and registry IDs are local.
        for part in [file.path, &requirement, &design, &identity_key] {
            digest.update(part.as_bytes());
            digest.update([0]);
        }
        Ok(Input {
            requirement,
            design,
            identity,
            revision: format!("{:x}", digest.finalize()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changing_any_selection_group_invalidates_a_pending_parse() {
        let mut selection = Selection::default();
        let first = selection.revision("doc");
        selection.automatic.insert("A-1".into());
        let next = selection.revision("doc");
        assert_ne!(first, next);
        selection.added.insert("A-2".into());
        let edited = selection.revision("doc");
        assert_ne!(edited, next);
        selection.excluded.insert("A-1".into());
        assert_ne!(selection.revision("doc"), edited);
        assert_ne!(selection.revision("doc"), selection.revision("other"));
    }

    #[test]
    fn clean_requires_confirmed_retirement_and_explicit_scope() -> Result<(), Error> {
        let ids = |values: &[&str]| values.iter().map(|s| s.to_string()).collect::<Codes>();
        let mut selection = Selection {
            automatic: ids(&["A-1", "A-2", "A-3", "A-4"]),
            ..Default::default()
        };
        let mut catalog = Catalog {
            active: ids(&["A-1"]),
            invalid: ids(&["A-2", "A-4"]),
            known: ids(&["A-1", "A-2", "A-4"]),
            complete: false,
        };
        let clean = Change::Clean(ids(&["A-1", "A-2", "A-3"]));
        selection.apply(&clean, &catalog)?;
        assert_eq!(selection.selected(), ids(&["A-1", "A-3", "A-4"]));
        catalog.complete = true;
        selection.apply(&clean, &catalog)?;
        assert_eq!(selection.selected(), ids(&["A-1", "A-4"]));
        Ok(())
    }
}
