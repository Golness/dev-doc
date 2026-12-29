use dev_doc_core::{
    branch::{BranchKind, branch_identity},
    creation::CreateDirectory,
    workspace::{WorkspaceError, Workspaces},
};
use std::{error::Error, fs, path::Path, process::Command};

fn git(root: &Path, args: &[&str]) -> Result<String, Box<dyn Error>> {
    let output = Command::new("git")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgSign=false",
        ])
        .args(args)
        .current_dir(root)
        .output()?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned().into());
    }
    Ok(String::from_utf8(output.stdout)?.trim().to_owned())
}
fn init(root: &Path) -> Result<(), Box<dyn Error>> {
    git(root, &["init", "--initial-branch=develop"])?;
    git(root, &["config", "user.name", "alice"])?;
    git(root, &["config", "user.email", "alice@example.invalid"])?;
    git(root, &["commit", "--allow-empty", "-m", "initial"])?;
    Ok(())
}
fn request(
    service: &Workspaces,
    root: &Path,
    title: &str,
    branch: bool,
) -> Result<CreateDirectory, Box<dyn Error>> {
    let context = service.creation_context("a", root)?;
    Ok(CreateDirectory {
        developer: "alice".into(),
        date: "2026-12-14".into(),
        title: title.into(),
        create_branch: branch,
        branch_kind: BranchKind::Feature,
        expected_branch: context.branch,
        expected_head: context.head,
        expected_project_path: context.snapshot.project_path,
    })
}

#[test]
fn creates_branch_and_directory_without_touching_user_files_then_locates_it()
-> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("repo");
    fs::create_dir(&root)?;
    init(&root)?;
    let service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    let head = git(&root, &["rev-parse", "HEAD"])?;
    fs::write(root.join("existing.txt"), "keep uncommitted bytes")?;
    let created =
        service.create_directory("a", &root, request(&service, &root, "新增 报表!", true)?)?;
    assert_eq!(created.directory, "alice/2026-12-14-新增 报表!");
    assert_eq!(
        git(&root, &["branch", "--show-current"])?,
        "feature/alice/2026-12-14-新增-报表"
    );
    assert_eq!(git(&root, &["rev-parse", "HEAD"])?, head);
    assert!(git(&root, &["symbolic-ref", "--quiet", "refs/heads/develop"]).is_err());
    assert_eq!(
        fs::read_to_string(root.join("existing.txt"))?,
        "keep uncommitted bytes"
    );
    assert!(root.join("docs").join(&created.directory).is_dir());
    let context = service.creation_context("a", &root)?;
    assert_eq!(
        context.existing_directory.as_deref(),
        Some(created.directory.as_str())
    );
    git(&root, &["switch", "develop"])?;
    assert_eq!(git(&root, &["branch", "--show-current"])?, "develop");
    git(&root, &["switch", "feature/alice/2026-12-14-新增-报表"])?;
    assert!(matches!(
        service.create_directory("a", &root, request(&service, &root, "another", false)?),
        Err(WorkspaceError::DirectoryExists)
    ));
    Ok(())
}

#[test]
fn stale_head_existing_branch_and_invalid_paths_have_no_directory_effect()
-> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("repo");
    fs::create_dir(&root)?;
    init(&root)?;
    let service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    let stale = request(&service, &root, "stale", true)?;
    git(&root, &["commit", "--allow-empty", "-m", "moved"])?;
    assert!(matches!(
        service.create_directory("a", &root, stale),
        Err(WorkspaceError::GitChanged)
    ));
    git(&root, &["branch", "feature/alice/2026-12-14-existing"])?;
    assert!(matches!(
        service.create_directory("a", &root, request(&service, &root, "existing", true)?),
        Err(WorkspaceError::BranchExists)
    ));
    for value in ["../escape", ".git", "NUL", "has/slash", "bad.", ""] {
        let mut invalid = request(&service, &root, "valid", false)?;
        invalid.developer = value.into();
        assert!(matches!(
            service.create_directory("a", &root, invalid),
            Err(WorkspaceError::InvalidPath)
        ));
    }
    let mut invalid = request(&service, &root, "bad-date", false)?;
    invalid.date = "2026-02-30".into();
    assert!(matches!(
        service.create_directory("a", &root, invalid),
        Err(WorkspaceError::InvalidPath)
    ));
    assert!(!root.join("docs").exists());
    assert_eq!(git(&root, &["branch", "--show-current"])?, "develop");
    Ok(())
}

#[test]
fn non_git_creation_uses_saved_path_and_refuses_duplicates() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("workspace");
    fs::create_dir(&root)?;
    let mut service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    service.set_project_path("a", &root, "notes/specs")?;
    assert!(!service.creation_context("a", &root)?.repository);
    let created =
        service.create_directory("a", &root, request(&service, &root, "plain", false)?)?;
    assert!(root.join("notes/specs").join(created.directory).is_dir());
    assert!(matches!(
        service.create_directory("a", &root, request(&service, &root, "plain", false)?),
        Err(WorkspaceError::DirectoryExists)
    ));
    Ok(())
}

#[test]
fn parses_branch_identities_and_reports_bare_date_ambiguity() -> Result<(), Box<dyn Error>> {
    for branch in [
        "feature/alice/2026-12-14-topic",
        "hotfix/alice/2026-12-14-topic",
        "hotfix/alice/20261214_topic",
        "hotfix/2026-12-14-topic",
        "alice/20261214-topic",
        "alice-2026-12-14-topic",
        "2026-12-14-topic",
    ] {
        assert!(branch_identity(branch).is_some());
    }
    assert!(branch_identity("feature/alice/2026-02-30-topic").is_none());
    assert!(branch_identity("hotfix/alice/2026-02-30-topic").is_none());
    assert!(branch_identity("hotfix/alice/2026-12-14-").is_none());
    assert!(branch_identity("release/alice/2026-12-14-topic").is_none());
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("repo");
    fs::create_dir(&root)?;
    init(&root)?;
    fs::create_dir_all(root.join("docs/alice/2026-12-14-topic"))?;
    fs::create_dir_all(root.join("docs/bob/2026-12-14-topic"))?;
    git(&root, &["switch", "-c", "2026-12-14-topic"])?;
    let context =
        Workspaces::open(&temp.path().join("settings.sqlite3"))?.creation_context("a", &root)?;
    assert!(context.ambiguous);
    assert!(context.existing_directory.is_none());
    Ok(())
}

#[test]
fn hotfix_creation_and_locate_share_branch_identity() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("repo");
    fs::create_dir(&root)?;
    init(&root)?;
    let service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    let mut input = request(&service, &root, "修复 报错!", true)?;
    input.branch_kind = BranchKind::Hotfix;
    let created = service.create_directory("a", &root, input)?;
    assert_eq!(
        created.branch.as_deref(),
        Some("hotfix/alice/2026-12-14-修复-报错")
    );
    assert_eq!(
        git(&root, &["branch", "--show-current"])?,
        created.branch.as_deref().ok_or("no branch")?
    );
    let context = service.creation_context("a", &root)?;
    assert_eq!(
        context.identity.ok_or("no identity")?.branch_kind,
        Some(BranchKind::Hotfix)
    );
    assert_eq!(
        context.existing_directory.as_deref(),
        Some(created.directory.as_str())
    );
    assert!(!context.ambiguous);
    Ok(())
}

#[cfg(windows)]
#[test]
fn creation_uses_actual_case_of_existing_parents() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("workspace");
    fs::create_dir_all(root.join("Docs/Alice"))?;
    fs::create_dir_all(root.join("Docs/Planning"))?;
    let mut service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    for project in ["docs", "docs/planning/specs"] {
        if project != "docs" {
            service.set_project_path("a", &root, project)?;
        }
        let created =
            service.create_directory("a", &root, request(&service, &root, "case", false)?)?;
        let snapshot = service.inspect("a", &root)?;
        assert_eq!(snapshot.project_path, project);
        let listed = &snapshot
            .directories
            .iter()
            .find(|entry| entry.path.eq_ignore_ascii_case(&created.directory))
            .ok_or("created directory was not listed")?
            .path;
        assert_eq!(
            service.resolve_directory("a", &root, listed)?,
            fs::canonicalize(root.join(project).join(&created.directory))?,
        );
        assert!(matches!(
            service.create_directory("a", &root, request(&service, &root, "case", false)?),
            Err(WorkspaceError::DirectoryExists)
        ));
    }
    Ok(())
}

#[test]
fn creation_rejects_linked_parent_inside_workspace() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("workspace");
    let target = root.join("docs").join("real");
    fs::create_dir_all(&target)?;
    let link = root.join("docs").join("alice");
    #[cfg(windows)]
    {
        let output = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .output()?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).into_owned().into());
        }
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &link)?;
    let service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    assert!(matches!(
        service.create_directory("a", &root, request(&service, &root, "linked", false)?),
        Err(WorkspaceError::OutsideWorkspace)
    ));
    assert!(!target.join("2026-12-14-linked").exists());
    Ok(())
}

#[test]
fn new_branch_creation_from_existing_or_ambiguous_documents() -> Result<(), Box<dyn Error>> {
    for kind in [BranchKind::Feature, BranchKind::Hotfix] {
        for ambiguous in [false, true] {
            let temp = tempfile::tempdir()?;
            let root = temp.path().join("repo");
            fs::create_dir(&root)?;
            init(&root)?;
            let service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
            let original = root.join("docs/alice/2026-12-14-old");
            fs::create_dir_all(&original)?;
            fs::write(original.join("keep.md"), "original content")?;
            let source = if ambiguous {
                fs::create_dir_all(root.join("docs/bob/2026-12-14-old"))?;
                "2026-12-14-old"
            } else {
                "feature/alice/2026-12-14-old"
            };
            git(&root, &["switch", "-c", source])?;
            let context = service.creation_context("a", &root)?;
            assert_eq!(context.ambiguous, ambiguous);
            assert!(matches!(
                service.create_directory("a", &root, request(&service, &root, "next", false)?),
                Err(WorkspaceError::DirectoryExists)
            ));
            // An existing target is refused before any branch mutation.
            assert!(matches!(
                service.create_directory("a", &root, request(&service, &root, "old", true)?),
                Err(WorkspaceError::DirectoryExists)
            ));
            assert_eq!(git(&root, &["branch", "--show-current"])?, source);
            let mut input = request(&service, &root, "next", true)?;
            input.branch_kind = kind;
            let created = service.create_directory("a", &root, input)?;
            assert!(created.branch_created);
            let current = service.creation_context("a", &root)?;
            assert_eq!(
                current.existing_directory.as_deref(),
                Some(created.directory.as_str())
            );
            assert_eq!(
                current.identity.ok_or("no identity")?.branch_kind,
                Some(kind)
            );
            assert_eq!(
                fs::read_to_string(original.join("keep.md"))?,
                "original content"
            );
        }
    }
    Ok(())
}

#[test]
fn writing_creates_by_branch_and_preserves_conflicting_files() -> Result<(), Box<dyn Error>> {
    use dev_doc_core::documents::FileSelection;
    use dev_doc_core::workspace::WorkspaceLocation;
    for prefix in ["feature", "hotfix"] {
        let temp = tempfile::tempdir()?;
        let root = fs::canonicalize(temp.path())?;
        init(&root)?;
        fs::create_dir_all(root.join("docs/alice/2026-12-17-topic"))?;
        fs::create_dir_all(root.join("docs/guide"))?;
        let branch = format!("{prefix}/alice/2026-12-17-topic");
        git(&root, &["switch", "-c", &branch])?;
        let location = WorkspaceLocation::new(root.clone(), "docs".into())?;
        for suffix in ["需求文档", "技术方案"] {
            let path = format!("topic-{suffix}.md");
            let selection = || FileSelection {
                project_path: "docs",
                directory: "alice/2026-12-17-topic",
                path: &path,
            };
            let other = FileSelection {
                directory: "guide",
                ..selection()
            };
            assert!(matches!(
                location.save_file(other, "# Draft", None, Some(&branch), &|| false),
                Err(WorkspaceError::GitChanged)
            ));
            assert!(matches!(
                location.save_file(selection(), "# Draft", Some(""), None, &|| false),
                Err(WorkspaceError::GitChanged)
            ));
            location.save_file(selection(), "# Draft", None, Some(&branch), &|| false)?;
            assert_eq!(
                fs::read_to_string(root.join("docs/alice/2026-12-17-topic").join(&path))?,
                "# Draft"
            );
            assert!(matches!(
                location.save_file(selection(), "overwrite", None, Some(&branch), &|| false),
                Err(WorkspaceError::FileChanged)
            ));
            location.save_file(
                selection(),
                "updated",
                Some("# Draft"),
                Some(&branch),
                &|| false,
            )?;
            assert!(matches!(
                location.save_file(
                    selection(),
                    "stale",
                    Some("# Draft"),
                    Some(&branch),
                    &|| false
                ),
                Err(WorkspaceError::FileChanged)
            ));
            assert!(matches!(
                location.save_file(
                    selection(),
                    "cancelled",
                    Some("updated"),
                    Some(&branch),
                    &|| true
                ),
                Err(WorkspaceError::Cancelled)
            ));
            assert_eq!(location.read_file(selection())?, "updated");
        }
        let selection = || FileSelection {
            project_path: "docs",
            directory: "alice/2026-12-17-topic",
            path: "topic-需求文档.md",
        };
        git(&root, &["switch", "develop"])?;
        assert!(matches!(
            location.save_file(
                selection(),
                "wrong branch",
                Some("updated"),
                Some(&branch),
                &|| false
            ),
            Err(WorkspaceError::GitChanged)
        ));
        assert_eq!(location.read_file(selection())?, "updated");
    }
    Ok(())
}
