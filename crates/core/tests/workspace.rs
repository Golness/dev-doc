use dev_doc_core::workspace::{WorkspaceError, Workspaces};
use std::{error::Error, fs};

#[test]
fn settings_survive_reopen_and_are_workspace_isolated() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let a = temp.path().join("a");
    let b = temp.path().join("b");
    fs::create_dir_all(a.join("notes/alice/2026-12-14-design"))?;
    fs::create_dir_all(b.join("docs/guide"))?;
    let db = temp.path().join("state.sqlite3");
    let mut service = Workspaces::open(&db)?;
    assert_eq!(service.inspect("a", &a)?.project_path, "docs");
    assert!(!service.inspect("a", &a)?.exists);
    let saved = service.set_project_path("a", &a, "notes")?;
    assert_eq!(saved.directories[0].path, "alice/2026-12-14-design");
    assert!(
        service
            .resolve_directory("a", &a, &saved.directories[0].path)?
            .is_dir()
    );
    drop(service);
    let service = Workspaces::open(&db)?;
    assert_eq!(service.inspect("a", &a)?.project_path, "notes");
    assert_eq!(service.inspect("b", &b)?.project_path, "docs");
    assert!(matches!(
        service.resolve_directory("a", &a, "../b"),
        Err(WorkspaceError::InvalidPath)
    ));
    Ok(())
}

#[test]
fn invalid_paths_do_not_change_settings_or_create_directories() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("workspace");
    fs::create_dir(&root)?;
    let mut service = Workspaces::open(&temp.path().join("state.sqlite3"))?;
    for path in [
        "../outside",
        "/absolute",
        "C:\\outside",
        "docs/../escape",
        "docs//bad",
    ] {
        assert!(matches!(
            service.set_project_path("a", &root, path),
            Err(WorkspaceError::InvalidPath)
        ));
    }
    assert_eq!(service.inspect("a", &root)?.project_path, "docs");
    assert!(!root.join("docs").exists());
    Ok(())
}
