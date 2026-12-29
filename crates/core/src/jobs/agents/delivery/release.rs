//! Prepare an immutable reviewed commit first. The second owner request confirms that exact OID.
use super::{Error, Facts, Result, hash, require};
use crate::{
    adapters::git::Git,
    documents::FileSelection,
    solution::{Inspection, ResultData},
    workspace::WorkspaceLocation,
};
use rusqlite::Transaction;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Release {
    pub run: String,
    pub version: u32,
    pub branch: String,
    pub base: String,
    pub commit: String,
    pub paths: Vec<String>,
    pub prepared: u64,
    pub published: Option<u64>,
    pub digest: String,
}

pub(super) struct Context<'a> {
    pub tx: &'a Transaction<'a>,
    pub scope: &'a str,
    pub target: &'a str,
    pub root: &'a WorkspaceLocation,
    pub selection: FileSelection<'a>,
    pub facts: &'a Facts,
    pub now: u64,
}
impl Context<'_> {
    pub fn prepare(
        &self,
        run: &str,
        version: u32,
        prior: Option<&Release>,
        library: &str,
    ) -> Result<Release> {
        let git = Git {
            cancelled: &|| false,
        };
        let root = &self.root.root;
        let candidate = super::super::coding::review::publication(
            self.tx,
            self.scope,
            self.target,
            run,
            version,
            self.now,
        )?;
        let base = super::super::planning::publication(
            self.tx,
            self.scope,
            self.target,
            &self.facts.version,
            &self.facts.rules,
        )?;
        require(
            self.facts.source == hash(serde_json::to_vec(&(&base.branch, &base.head))?)
                && library == base.library
                && candidate.tasks == base.tasks
                && candidate.version == self.facts.version,
        )?;
        let trace = self
            .root
            .trace_target(self.selection.directory)
            .map_err(|_| Error::Conflict)?;
        let destination = if let Some(source) = &trace {
            require(
                source.matches(&base.branch, &base.head) && self.selection.path == source.demand(),
            )?;
            let name = source.destination();
            git.check_hotfix(root, &base.branch, &base.head, &name)
                .map_err(|_| Error::Conflict)?;
            name
        } else {
            git.clean_feature(root, &base.branch, &base.head)
                .map_err(|_| Error::Conflict)?;
            base.branch.clone()
        };
        let manifest =
            crate::solution::manifest(&git, root, &base.head, &base.roots, &candidate.paths)
                .map_err(|_| Error::Conflict)?;
        require(manifest == candidate.manifest)?;
        let digest = hash(serde_json::to_vec(&(
            &self.facts,
            &candidate.stamp,
            &candidate.manifest,
        ))?);
        let paths = candidate.files.iter().map(|f| f.0.clone()).collect();
        let commit = if let Some(old) = prior {
            require(
                old.run == run
                    && old.version == version
                    && old.digest == digest
                    && old.base == base.head
                    && old.branch == destination
                    && old.published.is_none(),
            )?;
            old.commit.clone()
        } else {
            let title = self.selection.path.trim_end_matches("-需求文档.md");
            let kind = if trace.is_some() { "fix" } else { "feat" };
            let message = format!("{kind}: {title}\n\nDevDoc: {run} C{version}\n");
            git.candidate_commit(
                root,
                &base.head,
                candidate
                    .files
                    .iter()
                    .map(|(p, t)| (p.as_str(), t.as_str())),
                &message,
            )
            .map_err(|_| Error::Conflict)?
        };
        let ResultData::Baseline {
            version: live,
            matched: true,
            ..
        } = self
            .root
            .solution(
                FileSelection { ..self.selection },
                &Inspection::Baseline,
                &|| false,
            )
            .map_err(|_| Error::Conflict)?
        else {
            return Err(Error::Conflict);
        };
        require(
            live == self.facts.version
                && self
                    .root
                    .rule_matches(&self.selection, &self.facts.document, &self.facts.rules)
                    .map_err(|_| Error::Conflict)?,
        )?;
        if prior.is_some() {
            if trace.is_some() {
                git.publish_hotfix(root, &base.branch, &base.head, &destination, &commit)
            } else {
                git.fast_forward(root, &base.branch, &base.head, &commit)
            }
            .map_err(|_| Error::Conflict)?;
        }
        Ok(Release {
            run: run.to_owned(),
            version,
            branch: destination,
            base: base.head,
            commit,
            paths,
            prepared: prior.map_or(self.now, |old| old.prepared),
            published: prior.map(|_| self.now),
            digest,
        })
    }
}
