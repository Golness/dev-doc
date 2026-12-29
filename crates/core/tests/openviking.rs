use dev_doc_core::jobs::{ImportPhase, JobStatus};
use dev_doc_core::openviking::{self as ov, Failure, ImportError, Source};
use std::{error::Error, fs, path::Path, process::Command};

fn git(root: &Path, args: &[&str]) -> Result<(), Box<dyn Error>> {
    let mut command = Command::new("git");
    command.args(args).current_dir(root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    if !command.output()?.status.success() {
        return Err("test git command failed".into());
    }
    Ok(())
}

#[test]
fn immutable_versions_deduplicate_and_fence_retries() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("workspace");
    fs::create_dir_all(workspace.join("docs/guide"))?;
    let workspace = fs::canonicalize(workspace)?;
    git(
        &workspace,
        &[
            "init",
            "--initial-branch=feature/developer/2026-12-15-guide",
        ],
    )?;
    let file = workspace.join("docs/guide/config.yml");
    fs::write(&file, "name: test\n")?;
    let db = temp.path().join("state.sqlite3");
    let mut imports = ov::Imports::open(&db)?;
    let source = Source {
        workspace_id: "workspace-a".into(),
        workspace_name: "demo-system".into(),
        workspace,
        project_path: "docs".into(),
        directory: "guide".into(),
        path: "config.yml".into(),
    };
    assert!(matches!(
        ov::prepare(
            &mut imports,
            &source,
            "target",
            "viking://resources/test",
            "stale"
        ),
        Err(ImportError::Rejected(Failure::FileChanged))
    ));
    let first = ov::prepare(
        &mut imports,
        &source,
        "target",
        "viking://resources/test",
        "name: test\n",
    )?;
    assert!(first.execute);
    assert_eq!(first.record.hash, ov::digest("name: test\n"));
    assert!(
        !ov::prepare(
            &mut imports,
            &source,
            "target",
            "viking://resources/test",
            "name: test\n"
        )?
        .execute
    );
    ov::progress(
        &mut imports,
        &first.record.id,
        1,
        JobStatus::Running,
        ImportPhase::Checking,
        None,
    )?;
    ov::recover(&mut imports)?;
    assert_eq!(
        ov::status(&mut imports, &source, "target")?
            .ok_or("missing receipt")?
            .state,
        JobStatus::Interrupted
    );
    let retry = ov::prepare(
        &mut imports,
        &source,
        "target",
        "viking://resources/test",
        "name: test\n",
    )?;
    assert!(retry.execute);
    assert_eq!(retry.record.attempt, 2);
    assert_eq!(retry.record.original_uri, first.record.original_uri);
    assert!(matches!(
        ov::progress(
            &mut imports,
            &first.record.id,
            1,
            JobStatus::Succeeded,
            ImportPhase::Ready,
            None
        ),
        Err(ImportError::Rejected(Failure::StaleAttempt))
    ));
    ov::progress(
        &mut imports,
        &retry.record.id,
        2,
        JobStatus::Failed,
        ImportPhase::Failed,
        Some("OV_UPSTREAM"),
    )?;
    let last = ov::prepare(
        &mut imports,
        &source,
        "target",
        "viking://resources/test",
        "name: test\n",
    )?;
    assert_eq!(last.record.attempt, 3);
    for phase in [
        ImportPhase::Checking,
        ImportPhase::Uploading,
        ImportPhase::Verifying,
        ImportPhase::Indexing,
    ] {
        ov::progress(
            &mut imports,
            &last.record.id,
            3,
            JobStatus::Running,
            phase,
            None,
        )?;
    }
    let connection = rusqlite::Connection::open(&db)?;
    let events: i64 = connection.query_row("SELECT COUNT(*) FROM ov_import_events", [], |row| {
        row.get(0)
    })?;
    assert!(matches!(
        ov::progress(
            &mut imports,
            &last.record.id,
            3,
            JobStatus::Running,
            ImportPhase::Checking,
            None
        ),
        Err(ImportError::Rejected(Failure::InvalidState))
    ));
    assert_eq!(
        connection.query_row("SELECT COUNT(*) FROM ov_import_events", [], |row| row
            .get::<_, i64>(0))?,
        events
    );
    assert_eq!(
        ov::status(&mut imports, &source, "target")?
            .ok_or("receipt")?
            .phase,
        ImportPhase::Indexing
    );
    connection.execute_batch("CREATE TRIGGER fail_receipt_event BEFORE INSERT ON ov_import_events WHEN NEW.state='succeeded' BEGIN SELECT RAISE(ABORT, 'test storage failure'); END;")?;
    assert!(
        ov::progress(
            &mut imports,
            &last.record.id,
            3,
            JobStatus::Succeeded,
            ImportPhase::Ready,
            None
        )
        .is_err()
    );
    assert_eq!(
        ov::status(&mut imports, &source, "target")?
            .ok_or("missing receipt")?
            .state,
        JobStatus::Running
    );
    connection.execute_batch("DROP TRIGGER fail_receipt_event")?;
    ov::progress(
        &mut imports,
        &last.record.id,
        3,
        JobStatus::Succeeded,
        ImportPhase::Ready,
        None,
    )?;
    assert!(
        !ov::prepare(
            &mut imports,
            &source,
            "target",
            "viking://resources/test",
            "name: test\n"
        )?
        .execute
    );
    assert!(matches!(
        ov::progress(
            &mut imports,
            &last.record.id,
            3,
            JobStatus::Running,
            ImportPhase::Checking,
            None
        ),
        Err(ImportError::Rejected(Failure::StaleAttempt))
    ));
    ov::ensure_removable(&mut imports, "target", &last.record.indexed_uri)?;
    ov::removed(&mut imports, "target", &last.record.indexed_uri)?;
    assert!(ov::status(&mut imports, &source, "target")?.is_none());
    let reimported = ov::prepare(
        &mut imports,
        &source,
        "target",
        "viking://resources/test",
        "name: test\n",
    )?;
    assert!(reimported.execute);
    assert_eq!(reimported.record.attempt, 4);
    assert!(matches!(
        ov::ensure_removable(&mut imports, "target", &reimported.record.indexed_uri),
        Err(ImportError::Rejected(Failure::Busy))
    ));
    for phase in [
        ImportPhase::Checking,
        ImportPhase::Uploading,
        ImportPhase::Verifying,
        ImportPhase::Indexing,
    ] {
        ov::progress(
            &mut imports,
            &reimported.record.id,
            4,
            JobStatus::Running,
            phase,
            None,
        )?;
    }
    ov::progress(
        &mut imports,
        &reimported.record.id,
        4,
        JobStatus::Succeeded,
        ImportPhase::Ready,
        None,
    )?;
    assert!(ov::status(&mut imports, &source, "target")?.is_some());
    assert!(ov::status(&mut imports, &source, "other-target")?.is_none());
    let other = ov::prepare(
        &mut imports,
        &source,
        "other-target",
        "viking://resources/other",
        "name: test\n",
    )?;
    assert_ne!(other.record.id, first.record.id);
    fs::write(&file, "name: changed\n")?;
    assert!(ov::status(&mut imports, &source, "target")?.is_none());
    let changed = ov::prepare(
        &mut imports,
        &source,
        "target",
        "viking://resources/test",
        "name: changed\n",
    )?;
    assert_eq!(changed.record.original_uri, first.record.original_uri);
    assert_eq!(first.text, "name: test\n");
    assert_eq!(
        first.record.indexed_uri,
        "viking://resources/test/current/projects/demo-system/2026-12-15/guide/config.yml"
    );
    connection.execute(
        "UPDATE ov_imports SET phase='ready' WHERE id=?1",
        [&changed.record.id],
    )?;
    assert!(
        ov::status(&mut imports, &source, "target").is_err(),
        "corrupt state combinations must not become valid snapshots"
    );
    connection.execute(
        "UPDATE ov_imports SET phase='unknown' WHERE id=?1",
        [&changed.record.id],
    )?;
    assert!(
        ov::status(&mut imports, &source, "target").is_err(),
        "unknown persisted phases must fail explicitly"
    );
    connection.execute(
        "UPDATE ov_imports SET phase='queued' WHERE id=?1",
        [&changed.record.id],
    )?;
    let escaped = Source {
        path: "../outside.yml".into(),
        ..source
    };
    assert!(ov::status(&mut imports, &escaped, "target").is_err());
    Ok(())
}

#[test]
fn publication_recovery_fences_late_receipts_and_uncertain_writes() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("project");
    fs::create_dir_all(root.join("docs/guide"))?;
    git(
        &root,
        &["init", "--initial-branch=feature/dev/2026-12-15-guide"],
    )?;
    fs::write(root.join("docs/guide/test.md"), "candidate")?;
    let source = Source {
        workspace_id: "workspace".into(),
        workspace_name: "project".into(),
        workspace: fs::canonicalize(root)?,
        project_path: "docs".into(),
        directory: "guide".into(),
        path: "test.md".into(),
    };
    let db = temp.path().join("state.sqlite3");
    let upload = |store: &mut ov::Imports| -> Result<ov::ImportRecord, ImportError> {
        let record = ov::prepare(
            store,
            &source,
            "service",
            "viking://resources/test",
            "candidate",
        )?
        .record;
        for phase in [ImportPhase::Checking, ImportPhase::Uploading] {
            ov::progress(
                store,
                &record.id,
                record.attempt,
                JobStatus::Running,
                phase,
                None,
            )?;
        }
        Ok(record)
    };
    let mut store = ov::Imports::open(&db)?;
    let first = upload(&mut store)?;
    let base = ov::digest("base");
    assert!(matches!(
        ov::publication(&mut store, &first, Some(&base))?,
        ov::Publication::Write
    ));
    drop(store);
    let mut store = ov::Imports::open(&db)?;
    ov::recover(&mut store)?;
    let retry = upload(&mut store)?;
    assert!(matches!(
        ov::acknowledge(&mut store, &first, Some("late")),
        Err(ImportError::Rejected(Failure::StaleAttempt))
    ));
    for current in [None, Some(ov::digest("edit")), Some(first.hash.clone())] {
        assert!(matches!(
            ov::publication(&mut store, &retry, current.as_deref()),
            Err(ImportError::Rejected(Failure::Conflict))
        ));
    }
    assert!(matches!(
        ov::publication(&mut store, &retry, Some(&base))?,
        ov::Publication::Write
    ));
    ov::acknowledge(&mut store, &retry, Some("task-1"))?;
    ov::recover(&mut store)?;
    let resumed = upload(&mut store)?;
    assert!(
        matches!(ov::publication(&mut store,&resumed,Some(&resumed.hash))?,
        ov::Publication::Verify(Some(id)) if id=="task-1")
    );
    assert!(matches!(
        ov::publication(&mut store, &resumed, Some(&base)),
        Err(ImportError::Rejected(Failure::Conflict))
    ));
    Ok(())
}

#[test]
fn external_errors_preserve_cause_without_debug_payload() -> Result<(), Box<dyn Error>> {
    let error = Failure::ConfigWriteFailed.with_source(
        "write config",
        std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "fake-secret-sensitive-path",
        ),
    );
    assert_eq!(error.code(), "OV_CONFIG_WRITE_FAILED");
    assert_eq!(
        error
            .source()
            .and_then(|source| source.downcast_ref::<std::io::Error>())
            .map(std::io::Error::kind),
        Some(std::io::ErrorKind::PermissionDenied)
    );
    assert!(!format!("{error:?}").contains("fake-secret"));
    assert!(!error.to_string().contains("sensitive-path"));
    let sqlite = ImportError::Storage(rusqlite::Error::InvalidQuery);
    assert!(
        sqlite
            .source()
            .is_some_and(|source| source.is::<rusqlite::Error>())
    );
    Ok(())
}
