//! Detached delivery creates a new local branch, never moves HEAD or the source.
use super::Git;
use crate::workspace::WorkspaceError as Error;
use std::path::Path;

impl Git<'_> {
    pub(crate) fn check_hotfix(
        &self,
        root: &Path,
        from: &str,
        base: &str,
        target: &str,
    ) -> Result<(), Error> {
        self.clean_baseline(root, from, base)?;
        if !target.starts_with("hotfix/")
            || !self
                .run(root, &["check-ref-format", "--branch", target], None)?
                .0
        {
            return Err(Error::GitChanged);
        }
        let name = format!("refs/heads/{target}");
        let branches = self.query(
            root,
            &["for-each-ref", "--format=%(refname)", "refs/heads/"],
        )?;
        let worktrees = self.query(root, &["worktree", "list", "--porcelain", "-z"])?;
        if branches
            .lines()
            .chain(
                worktrees
                    .split('\0')
                    .filter_map(|s| s.strip_prefix("branch ")),
            )
            .any(|other| other.to_lowercase() == name.to_lowercase())
        {
            return Err(Error::BranchExists);
        }
        Ok(())
    }

    pub(crate) fn hotfix_matches(
        &self,
        root: &Path,
        target: &str,
        commit: &str,
    ) -> Result<bool, Error> {
        if !target.starts_with("hotfix/") || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::InvalidPath);
        }
        let name = format!("refs/heads/{target}");
        let receipt = format!("refs/dev-doc/receipts/{commit}");
        let refs = self.query(
            root,
            &[
                "for-each-ref",
                "--format=%(refname) %(objectname) %(symref)",
                &name,
                &receipt,
            ],
        )?;
        Ok([name, receipt].iter().all(|key| {
            refs.lines()
                .any(|r| r.trim_end() == format!("{key} {commit}"))
        }))
    }

    /// A private ref distinguishes an interrupted publication from an unrelated branch.
    pub(crate) fn publish_hotfix(
        &self,
        root: &Path,
        from: &str,
        base: &str,
        target: &str,
        commit: &str,
    ) -> Result<(), Error> {
        self.check_hotfix(root, from, base, target)?;
        if !matches!(commit.len(), 40 | 64)
            || !commit.bytes().all(|c| c.is_ascii_hexdigit())
            || self.query(root, &["show", "-s", "--format=%P", commit])? != base
        {
            return Err(Error::GitChanged);
        }
        let transaction = format!(
            "start\nverify refs/heads/{from} {base}\ncreate refs/heads/{target} {commit}\ncreate refs/dev-doc/receipts/{commit} {commit}\nprepare\ncommit\n"
        );
        let outcome = self.run(
            root,
            &["update-ref", "--no-deref", "--stdin"],
            Some(&transaction),
        );
        if self.hotfix_matches(root, target, commit)? {
            return Ok(());
        }
        outcome?;
        Err(Error::GitFailed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_competing_hotfix_gets_a_receipt() -> Result<(), Error> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let git = Git {
            cancelled: &|| false,
        };
        git.query(&root, &["init", "-q", "-b", "main"])?;
        git.query(&root, &["config", "user.name", "Test"])?;
        git.query(&root, &["config", "user.email", "test@example.com"])?;
        git.query(&root, &["commit", "-qm", "base", "--allow-empty"])?;
        let base = git.query(&root, &["rev-parse", "HEAD"])?;
        let candidate = |text| {
            git.candidate_commit(
                &root,
                &base,
                std::iter::once(("src/a.rs", text)),
                "fix: test",
            )
        };
        let a = candidate("first\n")?;
        let b = candidate("second\n")?;
        let target = "hotfix/author/2026-12-24-trace-test";
        let cancelled = Git {
            cancelled: &|| true,
        };
        assert!(
            cancelled
                .publish_hotfix(&root, "main", &base, target, &a)
                .is_err()
        );
        assert!(!git.hotfix_matches(&root, target, &a)?);
        let publish = |commit: &str| {
            Git {
                cancelled: &|| false,
            }
            .publish_hotfix(&root, "main", &base, target, commit)
        };
        let (one, two) = std::thread::scope(|threads| {
            let first = threads.spawn(|| publish(&a));
            let second = publish(&b);
            (first.join(), second)
        });
        let one = one.map_err(|_| Error::GitFailed)?;
        assert_ne!(one.is_ok(), two.is_ok());
        let (winner, loser) = if one.is_ok() { (&a, &b) } else { (&b, &a) };
        assert!(git.hotfix_matches(&root, target, winner)?);
        assert!(!git.hotfix_matches(&root, target, loser)?);
        assert_eq!(git.query(&root, &["rev-parse", "HEAD"])?, base);
        assert_eq!(git.current_branch(&root)?.as_deref(), Some("main"));
        assert!(git.query(&root, &["status", "--porcelain"])?.is_empty());
        git.query(&root, &["commit", "-qm", "advance", "--allow-empty"])?;
        assert!(
            git.publish_hotfix(&root, "main", &base, "hotfix/other", loser)
                .is_err()
        );
        assert!(git.hotfix_matches(&root, target, winner)?);
        Ok(())
    }
}
