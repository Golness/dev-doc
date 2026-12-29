//! Two slots per demand. Only the exact file state can unlock a page projection.
use crate::workspace::WorkspaceError as Error;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::path::Path;

pub(crate) struct Binding {
    pub proposal: bool,
    pub revision: String,
}

pub(crate) fn read(
    database: &Path,
    key: &str,
    binding: &Binding,
    library: &str,
) -> Result<Option<String>, Error> {
    let db = Connection::open(database)?;
    if !db.table_exists(None, "rule_display")? {
        return Ok(None);
    }
    Ok(db
        .query_row(
            "SELECT payload FROM rule_display
         WHERE demand=? AND proposal=? AND revision=? AND library=?",
            params![key, binding.proposal, binding.revision, library],
            |row| row.get(0),
        )
        .optional()?)
}

pub(crate) enum Update<'a> {
    Replace { library: &'a str, payload: &'a str },
    Rebind(&'a Binding),
    Discard,
}

pub(crate) fn publish(
    database: &Path,
    key: &str,
    after: &Binding,
    change: Update<'_>,
    save: impl FnOnce() -> Result<(), Error>,
) -> Result<(), Error> {
    let mut db = Connection::open(database)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS rule_display (
           demand TEXT NOT NULL, proposal INTEGER NOT NULL, revision TEXT NOT NULL,
           library TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(demand,proposal)
         )",
    )?;
    match change {
        Update::Replace { library, payload } => {
            tx.execute(
                "INSERT INTO rule_display(demand,proposal,revision,library,payload)
             VALUES (?,?,?,?,?) ON CONFLICT(demand,proposal) DO UPDATE SET
             revision=excluded.revision,library=excluded.library,payload=excluded.payload",
                params![key, after.proposal, after.revision, library, payload],
            )?;
        }
        Update::Rebind(before) if before.proposal && !after.proposal => {
            // Keeping the old list restores its original binding. Adoption promotes the proposal.
            tx.execute(
                "INSERT INTO rule_display(demand,proposal,revision,library,payload)
             SELECT demand,0,?,library,payload FROM rule_display
             WHERE demand=? AND proposal=1 AND revision=?
             ON CONFLICT(demand,proposal) DO UPDATE SET revision=excluded.revision,
             library=excluded.library,payload=excluded.payload",
                params![after.revision, key, before.revision],
            )?;
        }
        Update::Rebind(before) if before.revision != after.revision => {
            tx.execute(
                "UPDATE rule_display SET revision=? WHERE demand=? AND proposal=0 AND revision=?",
                params![after.revision, key, before.revision],
            )?;
        }
        Update::Rebind(_) | Update::Discard => {}
    }
    if !after.proposal {
        tx.execute(
            "DELETE FROM rule_display WHERE demand=? AND proposal=1",
            [key],
        )?;
    }
    // The file is authoritative. A failed compare-and-save rolls back the projection.
    // A crash after saving can leave a cache miss, never a match for a different revision.
    save()?;
    tx.commit().map_err(|_| Error::FileSaveUnconfirmed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rollback_and_adoption_are_scoped_to_the_observed_file()
    -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let db = temp.path().join("state.sqlite3");
        let active = Binding {
            proposal: false,
            revision: "first".into(),
        };
        let pending = Binding {
            proposal: true,
            revision: "proposal".into(),
        };
        let adopted = Binding {
            proposal: false,
            revision: "second".into(),
        };
        assert!(read(&db, "a", &active, "lib")?.is_none());
        let replace = |payload| Update::Replace {
            library: "lib",
            payload,
        };
        publish(&db, "a", &active, replace("old"), || Ok(()))?;
        let failed = publish(&db, "a", &active, replace("lost"), || {
            Err(Error::FileChanged)
        });
        assert!(matches!(failed, Err(Error::FileChanged)));
        publish(&db, "a", &pending, replace("new"), || Ok(()))?;
        assert_eq!(read(&db, "a", &active, "lib")?.as_deref(), Some("old"));
        assert!(read(&db, "b", &active, "lib")?.is_none());
        assert!(read(&db, "a", &active, "other")?.is_none());
        publish(&db, "a", &adopted, Update::Rebind(&pending), || Ok(()))?;
        assert_eq!(read(&db, "a", &adopted, "lib")?.as_deref(), Some("new"));
        assert!(read(&db, "a", &pending, "lib")?.is_none());
        assert!(read(&db, "a", &active, "lib")?.is_none());
        Ok(())
    }
}
