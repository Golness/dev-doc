//! Bounded local Git queries and an atomic same-commit branch transition.
use crate::workspace::WorkspaceError;
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

mod hotfix;
mod publication;

const MAX_OUTPUT_BYTES: usize = 64 * 1024;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(3);
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(10);

pub(crate) struct State {
    pub branch: Option<String>,
    pub head: Option<String>,
    pub developer: String,
    pub can_create_branch: bool,
}

fn capture(mut stream: impl Read, limit: usize) -> Result<Vec<u8>, WorkspaceError> {
    let mut bytes = Vec::new();
    let mut buffer = [0_u8; 4096];
    let mut exceeded = false;
    loop {
        let count = stream.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        if bytes.len() + count <= limit {
            bytes.extend_from_slice(&buffer[..count]);
        } else {
            exceeded = true;
        }
    }
    if exceeded {
        return Err(WorkspaceError::BudgetExceeded);
    }
    Ok(bytes)
}

pub(crate) struct Git<'a> {
    pub cancelled: &'a dyn Fn() -> bool,
}

impl Git<'_> {
    /// Return only the repository basename. Never propagate the configured URL.
    pub(crate) fn repository_name(&self, root: &Path) -> Result<Option<String>, WorkspaceError> {
        let (success, url) = self.run(
            root,
            &[
                "config",
                "--local",
                "--no-includes",
                "--get-all",
                "remote.origin.url",
            ],
            None,
        )?;
        if !success || url.is_empty() {
            return Ok(None);
        }
        if url.lines().count() != 1 {
            return Err(WorkspaceError::GitFailed);
        }
        let path = url
            .split(['?', '#'])
            .next()
            .unwrap_or_default()
            .trim_end_matches(['/', '\\']);
        let Some((_, name)) = path.rsplit_once(['/', '\\', ':']) else {
            return Ok(None);
        };
        Ok(Some(name.strip_suffix(".git").unwrap_or(name).to_owned()))
    }

    /// Read the attached branch without scanning unrelated repository metadata.
    pub(crate) fn current_branch(&self, root: &Path) -> Result<Option<String>, WorkspaceError> {
        let (success, branch) =
            self.run(root, &["symbolic-ref", "--quiet", "--short", "HEAD"], None)?;
        Ok(success.then_some(branch))
    }

    /// Both output readers are joined even after timeout; Git commands never invoke hooks or a shell.
    fn run(
        &self,
        root: &Path,
        args: &[&str],
        input: Option<&str>,
    ) -> Result<(bool, String), WorkspaceError> {
        let (success, text) = self.output(root, args, input, MAX_OUTPUT_BYTES)?;
        Ok((success, text.trim().to_owned()))
    }

    pub(crate) fn object(
        &self,
        root: &Path,
        args: &[&str],
        limit: usize,
    ) -> Result<String, WorkspaceError> {
        let (ok, data) = self.output(root, args, None, limit)?;
        if !ok {
            return Err(WorkspaceError::GitFailed);
        }
        Ok(data)
    }

    fn output(
        &self,
        root: &Path,
        args: &[&str],
        input: Option<&str>,
        limit: usize,
    ) -> Result<(bool, String), WorkspaceError> {
        self.index_output(root, args, input, limit, None)
    }
    fn index_output(
        &self,
        root: &Path,
        args: &[&str],
        input: Option<&str>,
        limit: usize,
        index: Option<&Path>,
    ) -> Result<(bool, String), WorkspaceError> {
        if (self.cancelled)() {
            return Err(WorkspaceError::Cancelled);
        }
        let mut command = Command::new("git");
        command
            .args([
                "--no-pager",
                "--literal-pathspecs",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
            ])
            .args(args)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_NO_LAZY_FETCH", "1");
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_CONFIG_COUNT",
            "GIT_CONFIG_PARAMETERS",
        ] {
            command.env_remove(key);
        }
        if let Some(path) = index {
            command.env("GIT_INDEX_FILE", path);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command
            .spawn()
            .map_err(|_| WorkspaceError::GitUnavailable)?;
        thread::scope(|scope| {
            let stdout = child.stdout.take().ok_or(WorkspaceError::GitFailed)?;
            let stderr = child.stderr.take().ok_or(WorkspaceError::GitFailed)?;
            let out = scope.spawn(move || capture(stdout, limit));
            let err = scope.spawn(move || capture(stderr, MAX_OUTPUT_BYTES));
            let started = Instant::now();
            // Keep the timeout live while streaming a bounded source blob to hash-object.
            let mut stdin = child.stdin.take().ok_or(WorkspaceError::GitFailed)?;
            let writer = scope.spawn(move || stdin.write_all(input.unwrap_or_default().as_bytes()));
            let result = (|| {
                loop {
                    if let Some(status) = child.try_wait()? {
                        return Ok(status.success());
                    }
                    if (self.cancelled)() {
                        return Err(WorkspaceError::Cancelled);
                    }
                    if started.elapsed() > COMMAND_TIMEOUT {
                        return Err(WorkspaceError::GitTimeout);
                    }
                    thread::sleep(CANCEL_POLL_INTERVAL);
                }
            })();
            if result.is_err() {
                let _ = child.kill();
            }
            let reaped = child.wait();
            let output = out.join().map_err(|_| WorkspaceError::GitFailed)?;
            let diagnostic = err.join().map_err(|_| WorkspaceError::GitFailed)?;
            let success = result?;
            reaped?;
            writer.join().map_err(|_| WorkspaceError::GitFailed)??;
            diagnostic?;
            let text = String::from_utf8(output?).map_err(|_| WorkspaceError::GitFailed)?;
            Ok((success, text))
        })
    }

    fn query(&self, root: &Path, args: &[&str]) -> Result<String, WorkspaceError> {
        let (success, text) = self.run(root, args, None)?;
        if !success {
            return Err(WorkspaceError::GitFailed);
        }
        Ok(text)
    }

    /// Read local repository state; no .git marker in the ancestry yields None.
    /// Nested workspace paths may be inspected, but branch creation is enabled only at the Git root.
    pub(crate) fn inspect(&self, root: &Path) -> Result<Option<State>, WorkspaceError> {
        let mut candidate = Some(root);
        let mut found = false;
        while let Some(path) = candidate {
            match fs::symlink_metadata(path.join(".git")) {
                Ok(_) => {
                    found = true;
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            candidate = path.parent();
        }
        if !found {
            return Ok(None);
        }
        let top = PathBuf::from(self.query(root, &["rev-parse", "--show-toplevel"])?);
        let (attached, branch) =
            self.run(root, &["symbolic-ref", "--quiet", "--short", "HEAD"], None)?;
        let (committed, head) = self.run(root, &["rev-parse", "--verify", "HEAD"], None)?;
        let (_, developer) = self.run(root, &["config", "--get", "user.name"], None)?;
        let git_dir = PathBuf::from(self.query(root, &["rev-parse", "--absolute-git-dir"])?);
        let in_progress = [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-merge",
            "rebase-apply",
            "sequencer",
            "BISECT_LOG",
        ]
        .iter()
        .any(|name| git_dir.join(name).exists());
        Ok(Some(State {
            branch: attached.then_some(branch),
            head: committed.then_some(head),
            developer,
            can_create_branch: attached
                && committed
                && !in_progress
                && fs::canonicalize(top)? == root,
        }))
    }

    /// Create a ref and redirect HEAD at the expected commit without touching the worktree or index.
    /// After an uncertain command outcome, reread Git state before reporting failure.
    pub(crate) fn create_branch(
        &self,
        root: &Path,
        branch: &str,
        expected_branch: &str,
        head: &str,
    ) -> Result<(), WorkspaceError> {
        if !self
            .run(root, &["check-ref-format", "--branch", branch], None)?
            .0
        {
            return Err(WorkspaceError::InvalidPath);
        }
        if self
            .run(
                root,
                &[
                    "show-ref",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{branch}"),
                ],
                None,
            )?
            .0
        {
            return Err(WorkspaceError::BranchExists);
        }
        if self.query(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])? != expected_branch {
            return Err(WorkspaceError::GitChanged);
        }
        // Verify the old HEAD commit while changing HEAD itself, without dereferencing its target.
        // Otherwise symref-update would turn the source branch itself into a symbolic reference.
        let transaction = format!(
            "start\ncreate refs/heads/{branch} {head}\noption no-deref\nsymref-update HEAD refs/heads/{branch} oid {head}\nprepare\ncommit\n"
        );
        match self.run(root, &["update-ref", "--stdin"], Some(&transaction)) {
            Ok((true, _)) => Ok(()),
            // A failed or interrupted command can have crossed the atomic commit point.
            outcome => {
                let current = Git {
                    cancelled: &|| false,
                }
                .inspect(root)?
                .ok_or(WorkspaceError::GitFailed)?;
                if current.branch.as_deref() == Some(branch)
                    && current.head.as_deref() == Some(head)
                {
                    return Ok(());
                }
                if current.branch.as_deref() != Some(expected_branch)
                    || current.head.as_deref() != Some(head)
                {
                    return Err(WorkspaceError::GitChanged);
                }
                outcome?;
                Err(WorkspaceError::GitFailed)
            }
        }
    }
}
