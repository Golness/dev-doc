//! SQLite receipts and events. The owning runtime thread retains this connection.
use crate::{
    jobs::{self, ImportPhase, JobStatus},
    openviking::{Failure, ImportError, ImportRecord, NewImport, Prepared, Publication},
};
use rusqlite::{Connection, OptionalExtension, params};
use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
const IMPORT_BUSY_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) struct ImportStore {
    connection: Connection,
}
impl ImportStore {
    pub(crate) fn open(database: &Path) -> Result<Self, ImportError> {
        let connection = Connection::open(database)?;
        connection.busy_timeout(IMPORT_BUSY_TIMEOUT)?;
        connection.execute_batch("CREATE TABLE IF NOT EXISTS ov_imports (
      id TEXT PRIMARY KEY, source_key TEXT NOT NULL, target_key TEXT NOT NULL,
      path TEXT NOT NULL, hash TEXT NOT NULL, content TEXT NOT NULL,
      state TEXT NOT NULL, phase TEXT NOT NULL, original_uri TEXT NOT NULL,indexed_uri TEXT NOT NULL,
      error TEXT,attempt INTEGER NOT NULL,updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ov_import_events (
      sequence INTEGER PRIMARY KEY, task_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      state TEXT NOT NULL, phase TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ov_publications (
      id TEXT PRIMARY KEY, base_hash TEXT, acknowledged INTEGER NOT NULL DEFAULT 0,
      index_task TEXT, dispatched INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS ov_removals (
      target_key TEXT NOT NULL,indexed_uri TEXT NOT NULL,removed_at INTEGER NOT NULL,
      PRIMARY KEY(target_key,indexed_uri)
    )")?;
        Ok(Self { connection })
    }
}
fn time() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}
fn record(row: &rusqlite::Row<'_>) -> rusqlite::Result<ImportRecord> {
    let receipt = ImportRecord {
        id: row.get(0)?,
        path: row.get(1)?,
        hash: row.get(2)?,
        state: JobStatus::parse(&row.get::<_, String>(3)?).ok_or(rusqlite::Error::InvalidQuery)?,
        phase: ImportPhase::parse(&row.get::<_, String>(4)?)
            .ok_or(rusqlite::Error::InvalidQuery)?,
        original_uri: row.get(5)?,
        indexed_uri: row.get(6)?,
        error: row.get(7)?,
        attempt: row.get(8)?,
        updated_at: row.get(9)?,
    };
    if !jobs::valid_import_state(receipt.state, receipt.phase) || receipt.attempt < 1 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(receipt)
}
const COLUMNS: &str = "id,path,hash,state,phase,original_uri,indexed_uri,error,attempt,updated_at";

/// Mark lost executions explicitly; call only at startup before accepting new work.
/// Retry reconciles the current remote document before attempting an atomic replacement.
/// # Errors
/// Returns SQLite failures; recovery state and its event are committed atomically.
pub fn recover(store: &mut ImportStore) -> Result<(), ImportError> {
    let connection = &mut store.connection;
    let transaction =
        connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let now = time();
    let recovery = params![
        JobStatus::Interrupted.as_str(),
        ImportPhase::Interrupted.as_str(),
        Failure::Interrupted.code(),
        now,
        JobStatus::Queued.as_str(),
        JobStatus::Running.as_str()
    ];
    transaction.execute(
        "INSERT INTO ov_import_events (task_id,attempt,state,phase,error,created_at)
         SELECT id,attempt,?1,?2,?3,?4 FROM ov_imports WHERE state IN (?5,?6)",
        recovery,
    )?;
    transaction.execute(
        "UPDATE ov_imports SET state=?1,phase=?2,error=?3,updated_at=?4 WHERE state IN (?5,?6)",
        recovery,
    )?;
    transaction.commit()?;
    Ok(())
}
/// Read the receipt for the current disk content; changed versions return no receipt.
/// # Errors
/// Returns file authorization/read failures or SQLite errors rather than an empty status.
pub fn status(
    store: &mut ImportStore,
    key: &str,
    hash: &str,
    target: &str,
) -> Result<Option<ImportRecord>, ImportError> {
    let query = format!(
        "SELECT {COLUMNS} FROM ov_imports
         WHERE source_key=?1 AND target_key=?2
           AND updated_at > COALESCE((SELECT removed_at FROM ov_removals
             WHERE target_key=ov_imports.target_key AND indexed_uri=ov_imports.indexed_uri),0)
         ORDER BY updated_at DESC, rowid DESC LIMIT 1"
    );
    Ok(store
        .connection
        .query_row(&query, params![key, target], record)
        .optional()?
        .filter(|item| item.hash == hash))
}
/// Freeze saved content and atomically accept a version or reuse its existing receipt.
/// `expected` must equal the current file. Failed attempts receive a new fencing token.
/// The caller owns execution and must persist a terminal receipt or recover it on restart.
/// # Errors
/// Returns FILE_CHANGED for stale input, workspace failures or SQLite transaction errors.
pub fn prepare(
    store: &mut ImportStore,
    input: NewImport,
    missing: Option<&ImportRecord>,
) -> Result<Prepared, ImportError> {
    let NewImport {
        id,
        key,
        target,
        hash,
        text,
        indexed_uri,
        path,
    } = input;
    let connection = &mut store.connection;
    let transaction =
        connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    // Different content versions cannot concurrently publish to one current file.
    let busy: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM ov_imports WHERE target_key=?1 AND indexed_uri=?2 AND state IN (?4,?5) AND id<>?3)",
        params![target,indexed_uri,id, JobStatus::Queued.as_str(), JobStatus::Running.as_str()], |row| row.get(0),
    )?;
    if busy {
        return Err(ImportError::Rejected(Failure::Busy));
    }
    let latest: Option<String> = transaction.query_row(
        "SELECT id FROM ov_imports WHERE target_key=?1 AND indexed_uri=?2 ORDER BY updated_at DESC,rowid DESC LIMIT 1",
        params![target,indexed_uri], |row| row.get(0),
    ).optional()?;
    let existing = transaction
        .query_row(
            &format!("SELECT {COLUMNS} FROM ov_imports WHERE id=?1"),
            [&id],
            record,
        )
        .optional()?;
    let removed_at: i64 = transaction.query_row(
        "SELECT COALESCE((SELECT removed_at FROM ov_removals WHERE target_key=?1 AND indexed_uri=?2),0)",
        params![target,indexed_uri], |row| row.get(0),
    )?;
    if let Some(prior) = missing {
        if prior.id != id
            || latest.as_ref() != Some(&id)
            || !existing.as_ref().is_some_and(|item| {
                item.state == JobStatus::Succeeded
                    && item.attempt == prior.attempt
                    && item.updated_at > removed_at
            })
        {
            return Err(ImportError::Rejected(Failure::StaleAttempt));
        }
    } else if let Some(item) = existing.as_ref().filter(|r| {
        !r.state.is_terminal()
            || (r.state == JobStatus::Succeeded
                && latest.as_deref() == Some(&r.id)
                && r.updated_at > removed_at)
    }) {
        return Ok(Prepared {
            record: item.clone(),
            text,
            execute: false,
        });
    }
    if let Some(item) = &existing {
        if missing.is_some() || item.updated_at <= removed_at {
            // A concurrent recreation must never turn a restore into a replacement.
            transaction.execute(
                "INSERT OR REPLACE INTO ov_publications (id,base_hash) VALUES (?1,NULL)",
                [&id],
            )?;
        } else if item.state == JobStatus::Succeeded {
            // A deliberate return to an older successful version is a fresh publication.
            transaction.execute("DELETE FROM ov_publications WHERE id=?1", [&id])?;
        } else if matches!(item.state, JobStatus::Interrupted | JobStatus::Failed) {
            // Old databases did not retain the version at interruption. Fail closed on
            // existing files when the earlier attempt may have sent a write.
            transaction.execute(
                "INSERT OR IGNORE INTO ov_publications (id,base_hash,dispatched)
              SELECT ?1,NULL,1 WHERE EXISTS (SELECT 1 FROM ov_import_events
                WHERE task_id=?1 AND attempt=?2 AND phase='uploading')",
                params![id, item.attempt],
            )?;
        }
    }
    let attempt = match existing {
        Some(item) => item
            .attempt
            .checked_add(1)
            .ok_or(ImportError::Rejected(Failure::InvalidState))?,
        None => 1,
    };
    let original_uri = indexed_uri.clone();
    let previous_time: i64 = transaction.query_row(
        "SELECT COALESCE(MAX(updated_at),0) FROM ov_imports WHERE target_key=?1 AND indexed_uri=?2",
        params![target, indexed_uri],
        |row| row.get(0),
    )?;
    let updated = time().max(previous_time.max(removed_at).saturating_add(1));
    transaction.execute("INSERT INTO ov_imports (id,source_key,target_key,path,hash,content,state,phase,original_uri,indexed_uri,error,attempt,updated_at)
     VALUES (?1,?2,?3,?4,?5,?6,?11,?12,?7,?8,NULL,?9,?10)
     ON CONFLICT(id) DO UPDATE SET state=excluded.state,phase=excluded.phase,error=NULL,attempt=excluded.attempt,updated_at=excluded.updated_at",
     params![id,key,target,path,hash,text,original_uri,indexed_uri,attempt,updated,JobStatus::Queued.as_str(),ImportPhase::Queued.as_str()])?;
    transaction.execute("INSERT INTO ov_import_events (task_id,attempt,state,phase,created_at) VALUES (?1,?2,?4,?5,?3)", params![id,attempt,updated,JobStatus::Queued.as_str(),ImportPhase::Queued.as_str()])?;
    transaction.commit()?;
    Ok(Prepared {
        record: ImportRecord {
            id,
            path,
            hash,
            state: JobStatus::Queued,
            phase: ImportPhase::Queued,
            original_uri,
            indexed_uri,
            error: None,
            attempt,
            updated_at: updated,
        },
        text,
        execute: true,
    })
}

/// NULL base_hash denotes absence. No row means this version has never attempted a write.
pub(crate) fn publication(
    store: &mut ImportStore,
    record: &ImportRecord,
    current: Option<&str>,
) -> Result<Publication, ImportError> {
    let tx = store
        .connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let hash: String = tx
        .query_row(
            "SELECT hash FROM ov_imports WHERE id=?1 AND attempt=?2 AND state=?3 AND phase=?4",
            params![
                record.id,
                record.attempt,
                JobStatus::Running.as_str(),
                ImportPhase::Uploading.as_str()
            ],
            |row| row.get(0),
        )
        .optional()?
        .ok_or(ImportError::Rejected(Failure::StaleAttempt))?;
    tx.execute(
        "INSERT OR IGNORE INTO ov_publications (id,base_hash) VALUES (?1,?2)",
        params![record.id, current],
    )?;
    let (base, acknowledged, task, dispatched): (Option<String>, bool, Option<String>, bool) = tx
        .query_row(
        "SELECT base_hash,acknowledged,index_task,dispatched FROM ov_publications WHERE id=?1",
        [&record.id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    let decision = if acknowledged && current == Some(hash.as_str()) {
        Publication::Verify(task)
    } else if !acknowledged
        && current == base.as_deref()
        && !(dispatched && current == Some(hash.as_str()))
    {
        // If a same-content write lost its reply, the bytes cannot prove whether it ran.
        tx.execute(
            "UPDATE ov_publications SET dispatched=1 WHERE id=?1",
            [&record.id],
        )?;
        Publication::Write
    } else {
        return Err(ImportError::Rejected(Failure::Conflict));
    };
    tx.commit()?;
    Ok(decision)
}

pub(crate) fn acknowledge(
    store: &mut ImportStore,
    record: &ImportRecord,
    task: Option<&str>,
) -> Result<(), ImportError> {
    let changed = store.connection.execute(
        "UPDATE ov_publications SET acknowledged=1,index_task=?3 WHERE id=?1 AND acknowledged=0 AND dispatched=1
         AND EXISTS (SELECT 1 FROM ov_imports WHERE id=?1 AND attempt=?2
           AND state=?4 AND phase=?5)",
        params![record.id, record.attempt, task, JobStatus::Running.as_str(), ImportPhase::Uploading.as_str()],
    )?;
    if changed != 1 {
        return Err(ImportError::Rejected(Failure::StaleAttempt));
    }
    Ok(())
}

/// Refuse removal while any content version for the same remote file is publishing.
/// The runtime holds its mutation admission lock until deletion is confirmed.
/// # Errors
/// Returns OV_BUSY for an active publication or a SQLite failure.
pub fn ensure_removable(
    store: &mut ImportStore,
    target: &str,
    uri: &str,
) -> Result<(), ImportError> {
    let busy: bool = store.connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM ov_imports WHERE target_key=?1 AND indexed_uri=?2 AND state IN (?3,?4))",
        params![target,uri, JobStatus::Queued.as_str(),JobStatus::Running.as_str()], |row| row.get(0),
    )?;
    if busy {
        return Err(ImportError::Rejected(Failure::Busy));
    }
    Ok(())
}

/// Invalidate deduplication only after the remote file is confirmed absent.
/// Import receipts and their audit events remain available locally.
/// # Errors
/// Returns SQLite failures; no remote deletion is performed here.
pub fn removed(store: &mut ImportStore, target: &str, uri: &str) -> Result<(), ImportError> {
    let connection = &mut store.connection;
    let transaction =
        connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    transaction.execute(
        "INSERT INTO ov_removals(target_key,indexed_uri,removed_at)
         VALUES (?1,?2,MAX(?3,COALESCE((SELECT MAX(updated_at)+1 FROM ov_imports WHERE target_key=?1 AND indexed_uri=?2),0)))
         ON CONFLICT(target_key,indexed_uri) DO UPDATE SET removed_at=MAX(ov_removals.removed_at,excluded.removed_at)",
        params![target,uri,time()],
    )?;
    transaction.commit()?;
    Ok(())
}

/// The attempt is a fencing token: a stale executor cannot finalize a later retry.
/// State and its audit event commit together; terminal receipts cannot transition again.
/// # Errors
/// Returns OV_INVALID_STATE, OV_STALE_ATTEMPT or a SQLite transaction failure.
pub fn progress(
    store: &mut ImportStore,
    id: &str,
    attempt: i64,
    state: JobStatus,
    phase: ImportPhase,
    error: Option<&str>,
) -> Result<(), ImportError> {
    let connection = &mut store.connection;
    let transaction =
        connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let (old_state, old_phase): (String, String) = transaction
        .query_row(
            "SELECT state,phase FROM ov_imports WHERE id=?1 AND attempt=?2",
            params![id, attempt],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or(ImportError::Rejected(Failure::StaleAttempt))?;
    let old_state =
        JobStatus::parse(&old_state).ok_or(ImportError::Rejected(Failure::InvalidState))?;
    let old_phase =
        ImportPhase::parse(&old_phase).ok_or(ImportError::Rejected(Failure::InvalidState))?;
    if old_state.is_terminal() {
        return Err(ImportError::Rejected(Failure::StaleAttempt));
    }
    if !jobs::import_transition(old_state, old_phase, state, phase) {
        return Err(ImportError::Rejected(Failure::InvalidState));
    }
    let now = time();
    let changed = transaction.execute(
        "UPDATE ov_imports SET state=?1,phase=?2,error=?3,updated_at=MAX(updated_at,?4)
         WHERE id=?5 AND attempt=?6 AND state IN (?7,?8)",
        params![
            state.as_str(),
            phase.as_str(),
            error,
            now,
            id,
            attempt,
            JobStatus::Queued.as_str(),
            JobStatus::Running.as_str()
        ],
    )?;
    if changed != 1 {
        return Err(ImportError::Rejected(Failure::StaleAttempt));
    }
    if old_phase == ImportPhase::Indexing
        && state == JobStatus::Failed
        && error == Some(Failure::IndexFailed.code())
    {
        // Only a definitive indexing failure allows a new batch against the same bytes.
        transaction.execute(
            "UPDATE ov_publications SET acknowledged=0,index_task=NULL,dispatched=0,
            base_hash=(SELECT hash FROM ov_imports WHERE id=?1) WHERE id=?1",
            [id],
        )?;
    }
    transaction.execute("INSERT INTO ov_import_events (task_id,attempt,state,phase,error,created_at) VALUES (?1,?2,?3,?4,?5,?6)", params![id,attempt,state.as_str(),phase.as_str(),error,now])?;
    transaction.commit()?;
    Ok(())
}
