//! Profile-owned investigation documents share the requirement pipeline without a checkout.
use crate::{
    adapters::{document_files, filesystem, git::Git},
    branch::{BranchKind, branch_name, segment, valid_date},
    creation::{CreatedDirectory, create_exclusive},
    workspace::{DocumentDirectory, WorkspaceError as Error, WorkspaceLocation},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const PREFIX: &str = "trace:";
const REPORT: &str = "diagnosis.md";
const RECORD: &str = "source.json";
const MAX_CASES: usize = 1024;
type Result<T> = std::result::Result<T, Error>;

/// Only Host-observed evidence may qualify a diagnosis for a repair requirement.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Diagnosis {
    pub key: String,
    pub environment: String,
    pub developer: String,
    pub date: String,
    pub project: String,
    pub branch: String,
    pub head: String,
    pub report: String,
    pub repair: Option<Repair>,
    #[serde(default)]
    pub defer: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Repair {
    pub deployed: String,
    pub source: String,
    pub evidence: String,
    pub expected: String,
    pub reproduction: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TraceTarget {
    key: String,
    environment: String,
    branch: String,
    head: String,
    developer: String,
    date: String,
    report: String,
    requirement: Option<String>,
    // Immutable evidence is covered by the case ID. Promotion only creates the derived document.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    deferred: Option<Repair>,
}

fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn valid_key(key: &str) -> bool {
    key.len() == 64
        && key
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

impl Repair {
    fn requirement(&self, head: &str, report: &str) -> Result<String> {
        if self.deployed != head
            || !crate::solution::eligible(&self.source)
            || !valid_key(&self.evidence)
            || self.source.is_empty()
            || self.reproduction.trim().is_empty()
            || self.expected.trim().is_empty()
        {
            return Err(Error::FileChanged);
        }
        Ok(format!(
            "# Trace 修复需求\n\n## 复现条件\n\n{}\n\n## 预期行为与回归验收\n\n{}\n\n## 核对范围\n\n{} @ {}\n\n## 诊断依据\n\n{}\n\n证据摘要 {}\n",
            self.reproduction, self.expected, self.source, head, report, self.evidence
        ))
    }
}

impl TraceTarget {
    fn title(&self) -> String {
        format!("trace-{}-{}", self.environment, &self.key[..12])
    }

    pub(crate) fn demand(&self) -> String {
        format!("{}-需求文档.md", self.title())
    }

    pub(crate) fn destination(&self) -> String {
        branch_name(
            BranchKind::Hotfix,
            &self.developer,
            &self.date,
            &self.title(),
        )
    }

    pub(crate) fn baseline(&self) -> (&str, &str, &str) {
        (&self.environment, &self.branch, &self.head)
    }

    pub(crate) fn has_requirement(&self) -> bool {
        self.requirement.is_some()
    }

    pub(crate) fn eligible(&self) -> bool {
        self.deferred.is_some() && !self.has_requirement()
    }

    pub(crate) fn matches(&self, branch: &str, head: &str) -> bool {
        self.requirement.is_some() && self.branch == branch && self.head == head
    }
}

impl WorkspaceLocation {
    /// Only the Worker's private database path can select a managed document root.
    pub fn with_profile(mut self, database: &Path, id: &str) -> Result<Self> {
        let profile = filesystem::workspace_root(database.parent().ok_or(Error::InvalidPath)?)?;
        let scope = serde_json::to_string(&(id, &self.root, &self.project_path))
            .map_err(|_| Error::InvalidPath)?;
        self.cases = Some((profile, format!("trace-cases/{}", digest(&scope))));
        Ok(self)
    }

    fn cases(&self) -> Result<Option<PathBuf>> {
        let Some((profile, relative)) = &self.cases else {
            return Ok(None);
        };
        checked_child(profile, relative)
    }

    fn case_path(&self, key: &str) -> Result<PathBuf> {
        if !valid_key(key) {
            return Err(Error::InvalidPath);
        }
        let parent = self.cases()?.ok_or(Error::NotFound)?;
        checked_child(&parent, key)?.ok_or(Error::NotFound)
    }

    pub(crate) fn trace_path(&self, selected: &str) -> Result<Option<PathBuf>> {
        let Some(key) = selected.strip_prefix(PREFIX) else {
            return Ok(None);
        };
        let path = self.case_path(key)?;
        let target = self.trace_target(selected)?.ok_or(Error::InvalidPath)?;
        let docs = checked_child(&path, "documents")?.ok_or(Error::NotFound)?;
        if digest(&document_files::read(&docs, REPORT)?) != target.report
            || target.requirement.as_ref().is_some_and(|expected| {
                document_files::read(&docs, &target.demand())
                    .map(|s| digest(&s))
                    .as_ref()
                    .ok()
                    != Some(expected)
            })
        {
            return Err(Error::FileChanged);
        }
        Ok(Some(docs))
    }

    pub(crate) fn trace_target(&self, selected: &str) -> Result<Option<TraceTarget>> {
        let Some(key) = selected.strip_prefix(PREFIX) else {
            return Ok(None);
        };
        let path = self.case_path(key)?;
        let mut target = read_target(&path, key)?;
        if let Some(draft) = &target.deferred {
            let docs = checked_child(&path, "documents")?.ok_or(Error::NotFound)?;
            if docs.join(target.demand()).try_exists()? {
                let text = document_files::read(&docs, &target.demand())?;
                let report = document_files::read(&docs, REPORT)?;
                if digest(&report) != target.report
                    || text != draft.requirement(&target.head, &report)?
                {
                    return Err(Error::FileChanged);
                }
                target.requirement = Some(digest(&text));
            }
        }
        Ok(Some(target))
    }

    /// The selected case is a content address, so replay cannot create another requirement.
    pub(crate) fn inspect_trace(&self, directory: &str, promote: bool) -> Result<TraceTarget> {
        let docs = self.trace_path(directory)?.ok_or(Error::InvalidPath)?;
        let target = self.trace_target(directory)?.ok_or(Error::InvalidPath)?;
        if !promote || target.requirement.is_some() {
            return Ok(target);
        }
        let report = document_files::read(&docs, REPORT)?;
        if digest(&report) != target.report {
            return Err(Error::FileChanged);
        }
        let text = target
            .deferred
            .as_ref()
            .ok_or(Error::InvalidPath)?
            .requirement(&target.head, &report)?;
        let state = (Git {
            cancelled: &|| false,
        })
        .inspect(&self.root)?
        .ok_or(Error::GitBranchUnavailable)?;
        if !state.can_create_branch
            || state.branch.as_ref() != Some(&target.branch)
            || state.head.as_ref() != Some(&target.head)
        {
            return Err(Error::GitChanged);
        }
        document_files::create(&docs, &target.demand(), &text)?;
        self.trace_path(directory)?;
        let saved = self
            .trace_target(directory)?
            .ok_or(Error::FileSaveUnconfirmed)?;
        if saved.requirement.is_none() {
            return Err(Error::FileSaveUnconfirmed);
        }
        Ok(saved)
    }

    pub(crate) fn list_traces(&self, dirs: &mut Vec<DocumentDirectory>) -> Result<()> {
        let Some(root) = self.cases()? else {
            return Ok(());
        };
        for (n, entry) in std::fs::read_dir(&root)?.enumerate() {
            if n >= MAX_CASES || dirs.len() >= 4096 {
                return Err(Error::BudgetExceeded);
            }
            let key = entry?
                .file_name()
                .into_string()
                .map_err(|_| Error::InvalidPath)?;
            if !valid_key(&key) {
                continue;
            }
            let path = self.case_path(&key)?;
            if !path.join(RECORD).try_exists()? {
                continue;
            }
            let source = read_target(&path, &key)?;
            dirs.push(DocumentDirectory {
                name: format!("{}-{}", source.date, source.title()),
                path: format!("{PREFIX}{key}"),
            });
        }
        Ok(())
    }

    /// Publish the marker last. Only complete, read-back checked cases are discoverable.
    /// # Errors
    /// Reject stale baselines, mismatched deployment evidence and ambiguous retries.
    pub fn record_diagnosis(
        &self,
        input: &Diagnosis,
        cancelled: &impl Fn() -> bool,
    ) -> Result<CreatedDirectory> {
        segment(&input.developer)?;
        if !valid_key(&input.key)
            || !valid_date(&input.date)
            || !matches!(input.environment.as_str(), "dev" | "test" | "pre" | "prod")
            || input.report.trim().is_empty()
            || input.project != self.project_path
        {
            return Err(Error::InvalidPath);
        }
        let verify = || -> Result<()> {
            if cancelled() {
                return Err(Error::Cancelled);
            }
            let git = Git { cancelled };
            let state = git
                .inspect(&self.root)?
                .ok_or(Error::GitBranchUnavailable)?;
            if !state.can_create_branch
                || state.branch.as_ref() != Some(&input.branch)
                || state.head.as_ref() != Some(&input.head)
            {
                return Err(Error::GitChanged);
            }
            Ok(())
        };
        verify()?;
        let requirement = input
            .repair
            .as_ref()
            .map(|repair| repair.requirement(&input.head, &input.report))
            .transpose()?
            .filter(|_| !input.defer);
        let source = TraceTarget {
            deferred: input.repair.as_ref().filter(|_| input.defer).cloned(),
            key: input.key.clone(),
            environment: input.environment.clone(),
            branch: input.branch.clone(),
            head: input.head.clone(),
            date: input.date.clone(),
            developer: input.developer.clone(),
            report: digest(&input.report),
            requirement: requirement.as_deref().map(digest),
        };
        let marker = serde_json::to_string(&source).map_err(|_| Error::InvalidPath)?;
        let case = digest(&marker);
        let directory = format!("{PREFIX}{case}");
        let (profile, scope) = self.cases.as_ref().ok_or(Error::InvalidPath)?;
        let relative = format!("{scope}/{case}");
        if checked_child(profile, &relative)?.is_none() {
            if let Some(root) = self.cases()?
                && std::fs::read_dir(root)?.take(MAX_CASES).count() >= MAX_CASES
            {
                return Err(Error::BudgetExceeded);
            }
            let docs = create_exclusive(profile, &format!("{relative}/documents"))?;
            document_files::create(&docs, REPORT, &input.report)?;
            if let Some(text) = &requirement {
                document_files::create(&docs, &source.demand(), text)?;
            }
            verify()?;
            let path = self.case_path(&case)?;
            if document_files::read(&docs, REPORT)? != input.report
                || (requirement.is_some()
                    && Some(document_files::read(&docs, &source.demand())?) != requirement)
            {
                return Err(Error::FileSaveUnconfirmed);
            }
            document_files::create(&path, RECORD, &marker)?;
        }
        self.trace_path(&directory)?;
        Ok(CreatedDirectory {
            directory,
            branch: Some(input.branch.clone()),
            branch_created: false,
        })
    }
}

fn checked_child(root: &Path, relative: &str) -> Result<Option<PathBuf>> {
    let path = filesystem::resolve(root, relative)?;
    if let Some(actual) = &path
        && actual != &root.join(relative)
    {
        return Err(Error::OutsideWorkspace);
    }
    Ok(path)
}

fn read_target(path: &Path, key: &str) -> Result<TraceTarget> {
    let text = document_files::read(path, RECORD)?;
    let target: TraceTarget = serde_json::from_str(&text).map_err(|_| Error::InvalidPath)?;
    if !valid_key(&target.key) || digest(&text) != key {
        return Err(Error::FileChanged);
    }
    Ok(target)
}
