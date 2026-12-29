//! Durable settings; the connection never leaves its owning thread.
pub(crate) mod rule_display;

use crate::workspace::{DEFAULT_PROJECT_PATH, WorkspaceError};
use rusqlite::{Connection, OptionalExtension, params};
use std::{path::Path, time::Duration};

pub(crate) fn track_flow(db: &Connection, key: &str) -> rusqlite::Result<()> {
    db.execute("INSERT INTO delivery_flow(identity,updated) VALUES (?,CAST(unixepoch('subsec')*1000 AS INTEGER))
        ON CONFLICT(identity) DO UPDATE SET updated=excluded.updated",[key])?;
    Ok(())
}

pub(crate) fn writers(
    db: &Connection,
    scope: &str,
    states: [&str; 3],
) -> rusqlite::Result<Vec<(String, String)>> {
    let mut query = db.prepare(
        "SELECT j.id,c.target FROM agent_jobs j
        LEFT JOIN review_jobs r ON r.job=j.id AND r.issue>0
        JOIN coding_runs c ON c.job=COALESCE(r.run,j.id)
        WHERE j.scope=? AND j.state IN (?,?,?)",
    )?;
    query
        .query_map(params![scope, states[0], states[1], states[2]], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?
        .collect()
}

pub(crate) struct Settings(Connection);

impl Settings {
    const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
    pub(crate) fn open(database: &Path) -> Result<Self, WorkspaceError> {
        if let Some(parent) = database.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let connection = Connection::open(database)?;
        connection.busy_timeout(Self::BUSY_TIMEOUT)?;
        // Include the canonical root so a reused registry ID cannot inherit another path's setting.
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS workspace_settings (
            workspace_id TEXT NOT NULL, workspace_path TEXT NOT NULL, project_path TEXT NOT NULL,
            PRIMARY KEY (workspace_id, workspace_path)
        );
        CREATE TABLE IF NOT EXISTS delivery_flow (
               identity TEXT NOT NULL UNIQUE, updated INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS delivery_project ON delivery_flow(
               json_extract(identity,'$[0]'),json_extract(identity,'$[1]'),json_extract(identity,'$[2]')
             );
             ",
        )?;
        Ok(Self(connection))
    }

    pub(crate) fn skill(
        &mut self,
        id: &str,
        root: &Path,
        name: &str,
        update: Option<(u32, String)>,
    ) -> Result<crate::workspace::SkillSettings, WorkspaceError> {
        let root = root.to_str().ok_or(WorkspaceError::InvalidPath)?;
        let tx = self
            .0
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS skill_settings(
          workspace_id TEXT NOT NULL, root TEXT NOT NULL, name TEXT NOT NULL,
          revision INTEGER NOT NULL, document TEXT NOT NULL, PRIMARY KEY(workspace_id,root,name))",
        )?;
        let read = || -> rusqlite::Result<Option<(u32, String)>> {
            tx.query_row("SELECT revision, document FROM skill_settings WHERE workspace_id=? AND root=? AND name=?",
              params![id,root,name],|row|Ok((row.get(0)?,row.get(1)?))).optional()
        };
        let before = read()?;
        let revision = before.as_ref().map_or(0, |row| row.0);
        let mut conflict = false;
        if let Some((expected, document)) = update {
            if revision != expected {
                conflict = true;
            } else {
                let next = revision
                    .checked_add(1)
                    .ok_or(WorkspaceError::BudgetExceeded)?;
                tx.execute("INSERT INTO skill_settings VALUES (?,?,?,?,?)
              ON CONFLICT(workspace_id,root,name) DO UPDATE SET revision=excluded.revision,document=excluded.document",
              params![id,root,name,next,document])?;
            }
        }
        let (revision, document) = read()?.map_or((0, None), |(r, d)| (r, Some(d)));
        tx.commit()?;
        Ok(crate::workspace::SkillSettings {
            revision,
            document,
            conflict,
        })
    }

    pub(crate) fn track(&mut self, key: &str) -> Result<(), WorkspaceError> {
        track_flow(&self.0, key)?;
        Ok(())
    }
    pub(crate) fn read(&self, id: &str, root: &Path) -> Result<String, WorkspaceError> {
        Self::project(&self.0, id, root)
    }
    pub(crate) fn project(
        db: &Connection,
        id: &str,
        root: &Path,
    ) -> Result<String, WorkspaceError> {
        let value = db.query_row(
            "SELECT project_path FROM workspace_settings WHERE workspace_id = ?1 AND workspace_path = ?2",
            params![id, root.to_string_lossy()], |row| row.get(0),
        ).optional()?;
        Ok(value.unwrap_or_else(|| DEFAULT_PROJECT_PATH.to_owned()))
    }

    pub(crate) fn write(
        &mut self,
        id: &str,
        root: &Path,
        value: &str,
    ) -> Result<(), WorkspaceError> {
        self.0.execute(
            "INSERT INTO workspace_settings (workspace_id, workspace_path, project_path) VALUES (?1, ?2, ?3)
             ON CONFLICT (workspace_id, workspace_path) DO UPDATE SET project_path = excluded.project_path",
            params![id, root.to_string_lossy(), value],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skill_revision_is_bound_to_registered_root() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("skills.sqlite");
        let mut store = crate::workspace::Workspaces::open(&path)?;
        let document = r#"{"source":"bundled","profiles":{}}"#.to_owned();
        let saved = store.skill_settings(
            "ws",
            dir.path(),
            "trace-diagnose",
            Some((0, document.clone())),
        )?;
        assert_eq!(saved.revision, 1);
        drop(store);
        let mut store = crate::workspace::Workspaces::open(&path)?;
        let stale = store.skill_settings(
            "ws",
            dir.path(),
            "trace-diagnose",
            Some((0, document.clone())),
        )?;
        assert!(stale.conflict);
        assert_eq!(stale.document, Some(document));
        assert_eq!(
            store
                .skill_settings("ws", &dir.path().join("other"), "trace-diagnose", None)?
                .revision,
            0
        );
        assert!(
            store
                .skill_settings("ws", dir.path(), "trace-diagnose", Some((1, "{}".into())))
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn tracking_indexes_demands_without_rule_storage() -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        let mut settings = Settings::open(&root.path().join("workspace.sqlite"))?;
        settings.track(r#"["ws","root","docs","guide","需求文档.md"]"#)?;
        let tables = settings
            .0
            .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        assert_eq!(tables, ["delivery_flow", "workspace_settings"]);
        Ok(())
    }
}
