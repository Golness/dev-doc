//! Build a local commit from the approved snapshot, without staging user files.
use super::Git;
use crate::workspace::WorkspaceError as Error;
use std::path::Path;

type Result<T> = std::result::Result<T, Error>;

impl Git<'_> {
    pub(crate) fn clean_feature(&self, root: &Path, branch: &str, head: &str) -> Result<()> {
        if !branch.starts_with("feature/") {
            return Err(Error::FileChanged);
        }
        self.clean_baseline(root, branch, head)
    }

    pub(super) fn clean_baseline(&self, root: &Path, branch: &str, head: &str) -> Result<()> {
        let state = self.inspect(root)?.ok_or(Error::GitFailed)?;
        if !state.can_create_branch
            || state.branch.as_deref() != Some(branch)
            || state.head.as_deref() != Some(head)
            || !self
                .query(
                    root,
                    &["status", "--porcelain", "-uno", "--ignore-submodules=none"],
                )?
                .is_empty()
        {
            return Err(Error::FileChanged);
        }
        Ok(())
    }

    pub(crate) fn candidate_commit<'a>(
        &self,
        root: &Path,
        head: &str,
        paths: impl Iterator<Item = (&'a str, &'a str)>,
        message: &str,
    ) -> Result<String> {
        let temp = tempfile::tempdir()?;
        let index = temp.path().join("index");
        let run = |args: &[&str], input: Option<&str>| {
            let (ok, value) =
                self.index_output(root, args, input, super::MAX_OUTPUT_BYTES, Some(&index))?;
            if !ok {
                return Err(Error::GitFailed);
            }
            Ok(value.trim().to_owned())
        };
        run(&["read-tree", head], None)?;
        let mut updates = String::new();
        let mut expected = Vec::new();
        for (path, text) in paths {
            let blob = run(&["hash-object", "-w", "--stdin"], Some(text))?;
            let entry = run(&["ls-tree", "-z", head, "--", path], None)?;
            let mode = if entry.is_empty() || entry.starts_with("100644 blob ") {
                "100644"
            } else if entry.starts_with("100755 blob ") {
                "100755"
            } else {
                return Err(Error::InvalidPath);
            };
            updates.push_str(&format!("{mode} {blob}\t{path}\0"));
            expected.push(path);
        }
        run(&["update-index", "-z", "--index-info"], Some(&updates))?;
        let tree = run(&["write-tree"], None)?;
        let names = run(
            &[
                "diff-tree",
                "--no-renames",
                "--no-commit-id",
                "--name-only",
                "-r",
                "-z",
                head,
                &tree,
            ],
            None,
        )?;
        let mut actual: Vec<_> = names.split_terminator('\0').collect();
        actual.sort_unstable();
        expected.sort_unstable();
        if actual.is_empty() || actual != expected {
            return Err(Error::FileChanged);
        }
        run(&["diff-tree", "--check", "-r", head, &tree], None)?;
        run(
            &["commit-tree", &tree, "-p", head, "-F", "-"],
            Some(message),
        )
    }

    /// Git owns worktree/index locking and refuses non-fast-forward or obstructed updates.
    /// If the process exits before SQLite commits, the stored preparation still names this OID.
    pub(crate) fn fast_forward(
        &self,
        root: &Path,
        branch: &str,
        base: &str,
        commit: &str,
    ) -> Result<()> {
        self.clean_feature(root, branch, base)?;
        if self.query(root, &["rev-parse", "--verify", &format!("{commit}^")])? != base {
            return Err(Error::FileChanged);
        }
        let _status = self.run(
            root,
            &[
                "merge",
                "--ff-only",
                "--no-stat",
                "--no-autostash",
                "--no-overwrite-ignore",
                "--no-edit",
                commit,
            ],
            None,
        );
        self.clean_feature(root, branch, commit)
    }
}
