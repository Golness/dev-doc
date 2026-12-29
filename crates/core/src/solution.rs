//! Read project worktree sources and retain commit-scoped access for historical evidence. Adoption uses the same branch and file guard as writing.
use crate::{
    adapters::git::Git,
    documents::FileSelection,
    workspace::{WorkspaceError as Error, WorkspaceLocation},
};
use sha2::{Digest, Sha256};
use std::path::Path;

// Unlike "." (legacy top-level files), this scope includes all eligible project sources.
const WORKTREE: &str = "./";
const TREE_BYTES: usize = 12 * 1024 * 1024;
const MAX_FILE: usize = 384 * 1024;
const MAX_LIST: usize = 1200 * 1024;

pub enum Inspection {
    Coding {
        head: String,
        roots: Vec<String>,
        paths: Vec<String>,
    },
    Baseline,
    Files {
        head: String,
        roots: Vec<String>,
    },
    Source {
        head: String,
        roots: Vec<String>,
        source: String,
    },
    Adopt {
        version: String,
        text: String,
    },
}
pub enum ResultData {
    Baseline {
        branch: String,
        head: String,
        version: String,
        matched: bool,
        exists: bool,
        roots: Vec<String>,
    },
    Files(Vec<String>),
    Source(String),
    Saved,
}
fn safe(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1024
        && !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|p| {
            !p.is_empty()
                && !p.starts_with('.')
                && !matches!(
                    p,
                    "node_modules" | "target" | "dist" | "vendor" | "build" | "assets"
                )
        })
}
pub(crate) fn eligible(path: &str) -> bool {
    if !safe(path) {
        return false;
    }
    let p = path.to_ascii_lowercase();
    let name = p.rsplit('/').next().unwrap_or_default();
    if [
        "secret",
        "credential",
        "password",
        "private-key",
        "keystore",
        "token.json",
        "id_rsa",
    ]
    .iter()
    .any(|key| p.contains(key))
    {
        return false;
    }
    match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some(
            "java" | "kt" | "rs" | "ts" | "tsx" | "jsx" | "js" | "mjs" | "vue" | "py" | "cs" | "go"
            | "php" | "c" | "cpp" | "h" | "rb" | "css" | "scss" | "swift",
        ) => true,
        Some("properties") => name.starts_with("messages") && p.contains("/i18n/"),
        Some("xml") => name.ends_with("mapper.xml"),
        _ => false,
    }
}
pub(crate) fn covered(path: &str, roots: &[String]) -> bool {
    eligible(path)
        && roots.iter().any(|dir| {
            if dir == WORKTREE {
                true
            } else if dir == "." {
                !path.contains('/')
            } else {
                path.strip_prefix(dir).is_some_and(|s| s.starts_with('/'))
            }
        })
}
pub(crate) fn editable(path: &str, roots: &[String]) -> bool {
    let lower = path.to_lowercase();
    covered(path, roots)
        && eligible(&lower)
        && path.len() <= 512
        && lower.split('/').all(|part| {
            let stem = part.split('.').next().unwrap_or_default();
            part.trim() == part
                && !part.ends_with('.')
                && !part.contains(['*', '?', '<', '>', '|', '"', '~'])
                && !matches!(
                    stem,
                    "con"
                        | "prn"
                        | "aux"
                        | "nul"
                        | "conin$"
                        | "conout$"
                        | "build"
                        | "settings"
                        | "gradlew"
                        | "mvnw"
                        | "setup"
                        | "gulpfile"
                        | "webpack"
                        | "vite"
                        | "rollup"
                        | "esbuild"
                        | "next"
                        | "postcss"
                        | "tailwind"
                )
                && !["com", "lpt"].iter().any(|p| {
                    stem.strip_prefix(p)
                        .is_some_and(|v| v.len() == 1 && v.bytes().all(|b| b.is_ascii_digit()))
                })
        })
}

fn read_text(actual: &Path) -> Result<String, Error> {
    let metadata = std::fs::symlink_metadata(actual)?;
    if !metadata.is_file()
        || metadata.len() > MAX_FILE as u64
        || std::fs::canonicalize(actual)? != actual
    {
        return Err(Error::InvalidPath);
    }
    use std::io::Read;
    let mut local = String::new();
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(1);
    }
    let handle = options.open(actual)?;
    if !handle.metadata()?.is_file() {
        return Err(Error::InvalidPath);
    }
    handle
        .take(MAX_FILE as u64 + 1)
        .read_to_string(&mut local)?;

    if local.len() > MAX_FILE || local.contains('\0') {
        return Err(Error::InvalidPath);
    }
    Ok(local)
}

// Git supplies project membership and ignore rules. A cached entry may have been deleted
// or replaced by a link, so membership never substitutes for checking the opened file.
fn worktree_paths(git: &Git<'_>, root: &Path, source: Option<&str>) -> Result<String, Error> {
    let mut args = vec![
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
    ];
    args.extend(source);
    git.object(root, &args, TREE_BYTES)
}

fn project_path(root: &Path, path: &str) -> Result<bool, Error> {
    let actual = root.join(path);
    for dir in actual.ancestors().skip(1).take_while(|p| *p != root) {
        if dir.join(".git").try_exists()? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn worktree_source(git: &Git<'_>, root: &Path, path: &str) -> Result<String, Error> {
    if !worktree_paths(git, root, Some(path))?
        .split('\0')
        .any(|p| p == path)
    {
        return Err(Error::InvalidPath);
    }
    let actual = root.join(path);
    let parent = actual.parent().ok_or(Error::InvalidPath)?;
    let _guard = crate::adapters::directory_guard::DirectoryGuard::acquire(root, parent)?;
    if !project_path(root, path)? {
        return Err(Error::InvalidPath);
    }
    read_text(&actual)
}

fn worktree_files(git: &Git<'_>, root: &Path) -> Result<Vec<String>, Error> {
    let listing = worktree_paths(git, root, None)?;
    let mut paths = std::collections::BTreeSet::new();
    let mut size = 0;
    for path in listing.split('\0').filter(|p| eligible(p)) {
        if (git.cancelled)() {
            return Err(Error::Cancelled);
        }
        let metadata = match std::fs::symlink_metadata(root.join(path)) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        if metadata.is_file() && metadata.len() <= MAX_FILE as u64 && paths.insert(path) {
            size += path.len();
            if size > MAX_LIST || paths.len() > 30000 {
                return Err(Error::BudgetExceeded);
            }
        }
    }
    Ok(paths.into_iter().map(str::to_owned).collect())
}

/// Freeze only committed, clean paths. New files exist solely in the private candidate.
pub(crate) fn manifest(
    git: &Git<'_>,
    root: &Path,
    head: &str,
    roots: &[String],
    paths: &[String],
) -> Result<String, Error> {
    check_head(git, root, head, roots)?;
    if !(1..=32).contains(&paths.len()) {
        return Err(Error::InvalidPath);
    }
    let mut seen = std::collections::HashSet::new();
    for path in paths {
        if !editable(path, roots) || !seen.insert(path.to_lowercase()) {
            return Err(Error::InvalidPath);
        }
    }
    // Resolve all requested entries together. No checkout, filters or index refresh.
    let mut args = vec!["ls-tree", "-z", head, "--"];
    args.extend(paths.iter().map(String::as_str));
    let tree = git.object(root, &args, MAX_LIST)?;
    let mut args = vec!["ls-files", "--stage", "-z", "--"];
    args.extend(paths.iter().map(String::as_str));
    let staged = git.object(root, &args, MAX_LIST)?;
    let mut result = std::collections::BTreeMap::new();
    for path in paths {
        let actual = root.join(path);
        let mut ancestor = actual.parent().ok_or(Error::InvalidPath)?;
        while !ancestor.try_exists()? {
            if std::fs::symlink_metadata(ancestor).is_ok() {
                return Err(Error::InvalidPath);
            }
            ancestor = ancestor.parent().ok_or(Error::InvalidPath)?;
        }
        let _guard = crate::adapters::directory_guard::DirectoryGuard::acquire(root, ancestor)?;
        if ancestor != root
            && ancestor
                .ancestors()
                .take_while(|p| *p != root)
                .any(|p| std::fs::symlink_metadata(p.join(".git")).is_ok())
        {
            return Err(Error::InvalidPath);
        }
        let entry = entries(&tree).find(|(_, p)| *p == path);
        let mut matches = entries(&staged).filter(|(_, p)| p.to_lowercase() == path.to_lowercase());
        let index = matches.next();
        if matches.next().is_some() {
            return Err(Error::FileChanged);
        }
        let digest = if entry.is_none() {
            if index.is_some()
                || !matches!(std::fs::symlink_metadata(&actual),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
            {
                return Err(Error::FileChanged);
            }
            None
        } else {
            let (meta, name) = entry.ok_or(Error::InvalidPath)?;
            let blob = meta
                .strip_prefix("100644 blob ")
                .ok_or(Error::InvalidPath)?;
            if name != path || index != Some((format!("100644 {blob} 0").as_str(), path.as_str())) {
                return Err(Error::FileChanged);
            }
            let body = git.object(root, &["cat-file", "blob", blob], MAX_FILE)?;
            let local = read_text(&actual)?;
            if body.contains('\0') || body.replace("\r\n", "\n") != local.replace("\r\n", "\n") {
                return Err(Error::FileChanged);
            }
            Some(format!("{:x}", Sha256::digest(body)))
        };
        result.insert(path, digest);
    }
    serde_json::to_string(&result).map_err(|_| Error::InvalidPath)
}
fn check_head(git: &Git<'_>, root: &Path, head: &str, roots: &[String]) -> Result<(), Error> {
    if roots != [WORKTREE]
        && (roots.is_empty() || roots.len() > 32 || roots.iter().any(|r| r != "." && !safe(r)))
    {
        return Err(Error::InvalidPath);
    }
    if !matches!(head.len(), 40 | 64)
        || !head.bytes().all(|c| c.is_ascii_hexdigit())
        || git
            .object(root, &["rev-parse", "--verify", "HEAD"], 128)?
            .trim()
            != head
    {
        return Err(Error::GitChanged);
    }
    Ok(())
}
fn entries(tree: &str) -> impl Iterator<Item = (&str, &str)> {
    tree.split('\0').filter_map(|entry| entry.split_once('\t'))
}

impl WorkspaceLocation {
    /// Read one eligible project file or a legacy committed source at the checked HEAD.
    /// # Errors
    /// Reject changed HEAD, disallowed paths, links, non-text files and oversized content.
    pub fn source_at(
        &self,
        head: &str,
        roots: &[String],
        source: &str,
        cancelled: &impl Fn() -> bool,
    ) -> Result<String, Error> {
        let git = Git { cancelled };
        let root = &self.root;
        check_head(&git, root, head, roots)?;
        if !covered(source, roots) {
            return Err(Error::InvalidPath);
        }
        if roots == [WORKTREE] {
            return worktree_source(&git, root, source);
        }
        let row = git.object(root, &["ls-tree", "-z", head, "--", source], 4096)?;
        let (meta, _) = entries(&row)
            .find(|(mode, p)| mode.starts_with("100") && *p == source)
            .ok_or(Error::InvalidPath)?;
        let blob = meta
            .strip_prefix("100644 blob ")
            .or_else(|| meta.strip_prefix("100755 blob "))
            .ok_or(Error::InvalidPath)?;
        let body = git.object(root, &["cat-file", "blob", blob], MAX_FILE)?;
        if body.contains('\0') {
            return Err(Error::InvalidPath);
        }
        Ok(body)
    }

    /// Recheck document scope and HEAD on the serialized workspace lane.
    /// # Errors
    /// Returns a conflict on drift and rejects links, non-source objects and excessive output.
    pub fn solution(
        &self,
        file: FileSelection<'_>,
        action: &Inspection,
        cancelled: &impl Fn() -> bool,
    ) -> Result<ResultData, Error> {
        let git = Git { cancelled };
        let root = &self.root;
        let dir = self.resolve_directory_at(file.project_path, file.directory)?;
        match action {
            Inspection::Coding { head, roots, paths } => {
                return manifest(&git, root, head, roots, paths).map(ResultData::Source);
            }
            Inspection::Files { head, roots } => {
                check_head(&git, root, head, roots)?;
                if roots.as_slice() == [WORKTREE] {
                    return worktree_files(&git, root).map(ResultData::Files);
                }
                let mut args = vec!["ls-tree", "-rz", head, "--"];
                if !roots.iter().any(|v| v == ".") {
                    args.extend(roots.iter().map(String::as_str));
                }
                let tree = git.object(root, &args, TREE_BYTES)?;
                let paths: Vec<_> = entries(&tree)
                    .filter(|(mode, p)| mode.starts_with("100") && covered(p, roots))
                    .map(|(_, p)| p.to_owned())
                    .collect();
                if paths.iter().map(String::len).sum::<usize>() > MAX_LIST || paths.len() > 30000 {
                    return Err(Error::BudgetExceeded);
                }
                return Ok(ResultData::Files(paths));
            }
            Inspection::Source {
                head,
                roots,
                source,
            } => {
                return self
                    .source_at(head, roots, source, cancelled)
                    .map(ResultData::Source);
            }
            _ => {}
        }
        let input = self.rule_input(&file, cancelled)?;
        let name = format!(
            "{}技术方案.md",
            file.path
                .strip_suffix("需求文档.md")
                .ok_or(Error::InvalidPath)?
        );
        let exists = match std::fs::symlink_metadata(dir.join(&name)) {
            Ok(_) => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        let branch = git.current_branch(root)?.unwrap_or_default();
        let head = git
            .object(root, &["rev-parse", "--verify", "HEAD"], 128)?
            .trim()
            .to_owned();
        let matched = if let Some(target) = self.trace_target(file.directory)? {
            target.matches(&branch, &head) && file.path == target.demand()
        } else {
            match self.requirement_target(file.project_path, file.directory, &branch, cancelled) {
                Ok((_, name)) => file.path == name,
                Err(Error::GitChanged) => false,
                Err(e) => return Err(e),
            }
        };
        let version = format!(
            "{:x}",
            Sha256::digest(format!("{}\0{branch}\0{head}\0{exists}", input.revision))
        );
        if let Inspection::Adopt {
            version: expected,
            text,
        } = action
        {
            if !matched || *expected != version || text.trim().is_empty() {
                return Err(Error::FileChanged);
            }
            let target = FileSelection {
                path: &name,
                ..file
            };
            self.save_file(
                FileSelection { ..target },
                text,
                exists.then_some(input.design.as_str()),
                Some(&branch),
                cancelled,
            )?;
            if self.read_file(target)? != *text {
                return Err(Error::FileSaveUnconfirmed);
            }
            return Ok(ResultData::Saved);
        }
        Ok(ResultData::Baseline {
            version,
            branch,
            head,
            exists,
            matched,
            roots: vec![WORKTREE.to_owned()],
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn coding_rejects_unsafe_or_build_targets() {
        let roots = vec!["app".to_owned()];
        assert!(editable("app/src/Example.java", &roots));
        for path in [
            "app/src/NUL.ts",
            "app/build.rs",
            "app/VENDOR/X.js",
            "app/src/FOO~1.java",
            "app/src/foo. /main.rs",
            "app/src/./a.ts",
            "app/src/secret.ts",
            "app/build.gradle.kt",
            "app/src/a.ts:alt",
            "app/.github/x.ts",
            "app/src/x*.js",
        ] {
            assert!(!editable(path, &roots), "{path}");
        }
    }
    #[test]
    fn paths_respect_directory_boundaries() {
        let roots = vec!["app".to_owned()];
        assert!(covered("app/src/orders/Handler.java", &roots));
        for path in [
            "app2/src/Foo.java",
            "app/../app/Foo.java",
            "app/.env",
            "app/.git/config.ts",
            "app/config.properties",
            "app/token.json",
            "app/node_modules/x.js",
            "app/src/credentials.ts",
            "app/foo.png",
            "app/src\\foo.ts",
        ] {
            assert!(!covered(path, &roots));
        }
    }
}
