use dev_doc_core::documents::FileSelection;
use dev_doc_core::workspace::{WorkspaceError, Workspaces};
use std::{error::Error, fs};

#[test]
fn previews_are_complete_bounded_and_scoped_to_the_selected_directory() -> Result<(), Box<dyn Error>>
{
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("workspace");
    let directory = workspace.join("docs/guide");
    fs::create_dir_all(directory.join("nested"))?;
    fs::write(directory.join("nested/design.md"), "# 设计\n\n正文")?;
    fs::write(directory.join("empty.txt"), "")?;
    fs::write(directory.join(".secret"), "hidden")?;
    fs::write(directory.join("binary.bin"), [0, 255])?;
    fs::write(directory.join("large.txt"), vec![b'a'; 256 * 1024 + 1])?;
    let service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    let files = service.list_files("a", &workspace, "guide")?;
    assert_eq!(files.len(), 4);
    assert!(
        files
            .iter()
            .any(|file| file.path == "nested/design.md" && file.size > 0)
    );
    assert_eq!(
        service.read_file("a", &workspace, selection("guide", "nested/design.md"))?,
        "# 设计\n\n正文"
    );
    assert_eq!(
        service.read_file("a", &workspace, selection("guide", "empty.txt"))?,
        ""
    );
    assert!(matches!(
        service.read_file("a", &workspace, selection("guide", "binary.bin")),
        Err(WorkspaceError::UnsupportedFile)
    ));
    assert!(matches!(
        service.read_file("a", &workspace, selection("guide", "large.txt")),
        Err(WorkspaceError::FileTooLarge)
    ));
    for path in [
        "../other.txt",
        "C:/private.txt",
        "/private.txt",
        "nested/../../other.txt",
    ] {
        assert!(matches!(
            service.read_file("a", &workspace, selection("guide", path)),
            Err(WorkspaceError::InvalidPath)
        ));
    }
    assert!(
        service
            .read_file("a", &workspace, selection("missing", "empty.txt"))
            .is_err()
    );
    Ok(())
}

#[test]
fn entry_changes_are_local_and_refuse_stale_files() -> Result<(), Box<dyn Error>> {
    use dev_doc_core::{documents::EntryChange, workspace::WorkspaceLocation};
    let temp = tempfile::tempdir()?;
    let root = fs::canonicalize(temp.path())?;
    fs::create_dir_all(root.join("docs/guide"))?;
    let location = WorkspaceLocation::new(root.clone(), "docs".into())?;
    let change = |path: &str, action: EntryChange| {
        location.change_entry(selection("guide", path), &action, &|| false)
    };
    change("notes", EntryChange::CreateFolder)?;
    change("notes/test.md", EntryChange::CreateFile)?;
    change(
        "notes/test.md",
        EntryChange::RenameFile {
            name: "safe.md".into(),
            expected: String::new(),
        },
    )?;
    assert!(
        change(
            "notes/safe.md",
            EntryChange::DeleteFile {
                expected: "stale".into()
            }
        )
        .is_err()
    );
    assert!(change("notes", EntryChange::DeleteFolder).is_err());
    assert!(
        change(
            "notes/safe.md",
            EntryChange::RenameFile {
                name: "评论.md".into(),
                expected: String::new()
            }
        )
        .is_err()
    );
    change(
        "notes/safe.md",
        EntryChange::DeleteFile {
            expected: String::new(),
        },
    )?;
    change("notes", EntryChange::DeleteFolder)?;
    assert!(!root.join("docs/guide/notes").exists());
    Ok(())
}

#[test]
fn file_discovery_rejects_an_incomplete_list() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("workspace");
    let directory = workspace.join("docs/guide");
    fs::create_dir_all(&directory)?;
    for index in 0..1025 {
        fs::write(directory.join(format!("file-{index}.txt")), "")?;
    }
    let service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    assert!(matches!(
        service.list_files("a", &workspace, "guide"),
        Err(WorkspaceError::FileBudgetExceeded)
    ));
    Ok(())
}

#[test]
fn edits_preserve_conflicting_content_and_reject_escaping_paths() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("workspace");
    let directory = workspace.join("docs/guide");
    fs::create_dir_all(&directory)?;
    let path = directory.join("design.md");
    fs::write(&path, "original")?;
    let service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    assert_eq!(
        service.write_file(
            "a",
            &workspace,
            selection("guide", "design.md"),
            "new",
            "original"
        )?,
        "new"
    );
    assert_eq!(fs::read_to_string(&path)?, "new");
    fs::write(&path, "external")?;
    assert!(matches!(
        service.write_file(
            "a",
            &workspace,
            selection("guide", "design.md"),
            "stale",
            "new"
        ),
        Err(WorkspaceError::FileChanged)
    ));
    assert_eq!(fs::read_to_string(&path)?, "external");
    assert!(
        service
            .write_file(
                "a",
                &workspace,
                selection("guide", "../outside.md"),
                "bad",
                ""
            )
            .is_err()
    );
    assert!(
        service
            .write_file("a", &workspace, selection("guide", "missing.md"), "bad", "")
            .is_err()
    );
    assert!(matches!(
        service.write_file(
            "a",
            &workspace,
            selection("guide", "design.md"),
            &"x".repeat(256 * 1024 + 1),
            "external"
        ),
        Err(WorkspaceError::FileTooLarge)
    ));
    assert_eq!(fs::read_to_string(&path)?, "external");
    service.write_file(
        "a",
        &workspace,
        selection("guide", "design.md"),
        "",
        "external",
    )?;
    assert_eq!(fs::read_to_string(&path)?, "");
    Ok(())
}

fn selection<'a>(directory: &'a str, path: &'a str) -> FileSelection<'a> {
    FileSelection {
        project_path: "docs",
        directory,
        path,
    }
}

#[test]
fn changed_project_path_cannot_retarget_a_loaded_document() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("workspace");
    for project in ["docs", "manuals"] {
        let directory = workspace.join(project).join("guide");
        fs::create_dir_all(&directory)?;
        fs::write(directory.join("design.md"), "original")?;
    }
    let mut service = Workspaces::open(&temp.path().join("settings.sqlite3"))?;
    let original = service.read_file("a", &workspace, selection("guide", "design.md"))?;
    service.set_project_path("a", &workspace, "manuals")?;
    assert!(matches!(
        service.read_file("a", &workspace, selection("guide", "design.md")),
        Err(WorkspaceError::FileChanged)
    ));
    assert!(matches!(
        service.write_file(
            "a",
            &workspace,
            selection("guide", "design.md"),
            "draft",
            &original
        ),
        Err(WorkspaceError::FileChanged)
    ));
    for project in ["docs", "manuals"] {
        assert_eq!(
            fs::read_to_string(workspace.join(project).join("guide/design.md"))?,
            "original"
        );
    }
    service.write_file(
        "a",
        &workspace,
        FileSelection {
            project_path: "manuals",
            directory: "guide",
            path: "design.md",
        },
        "manuals edit",
        "original",
    )?;
    assert_eq!(
        fs::read_to_string(workspace.join("manuals/guide/design.md"))?,
        "manuals edit"
    );
    assert_eq!(
        fs::read_to_string(workspace.join("docs/guide/design.md"))?,
        "original"
    );
    Ok(())
}
