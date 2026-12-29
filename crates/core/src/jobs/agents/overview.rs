//! Read a consistent page without leasing, expiring or acknowledging any job.
use super::{
    Connection, Error, OptionalExtension, OverviewRow, Reply, Result, Status, Transaction, check,
    coding, hash, now_ms, params,
};
use crate::adapters::filesystem;
use std::path::Path;

const PAGE: u16 = 20;

pub(super) fn track(
    tx: &Transaction,
    scope: &str,
    plan: &super::Plan,
    key: &str,
    flow: super::FlowTarget,
) -> Result<()> {
    use crate::{adapters::sqlite, workspace::WorkspaceLocation};
    let super::FlowTarget {
        id,
        workspace,
        project,
        directory,
        path,
    } = flow;
    check(hash(serde_json::to_vec(&("owner", &id, &workspace))?) == scope)?;
    let mut target = hash(serde_json::to_vec(&(scope, &directory, &path, &project))?);
    require_idle(tx, scope, &hash(format!("task-plan:{target}")))?;
    super::delivery::admit(tx, scope, &target, key)?;
    if plan.recipe == super::planning::RECIPE {
        target = hash(format!("task-plan:{target}"));
    }
    check(
        plan.inputs
            .first()
            .and_then(|s| s.split_once('.'))
            .is_some_and(|(key, _)| key == target),
    )?;
    let location = WorkspaceLocation::new(workspace.into(), project).map_err(|_| Error::Invalid)?;
    let key = location
        .requirement_key(&id, &directory, &path)
        .map_err(|_| Error::Invalid)?;
    sqlite::track_flow(tx, &key)?;
    Ok(())
}

pub(super) fn require_idle(tx: &Transaction, scope: &str, plan: &str) -> Result<()> {
    if coding::active_writer(tx, scope, plan)?.is_some() {
        return Err(Error::Busy);
    }
    Ok(())
}

pub(super) fn read(
    db: &mut Connection,
    scope: &str,
    id: &str,
    workspace: &str,
    project: &str,
    after: u32,
) -> Result<Reply> {
    check(hash(serde_json::to_vec(&("owner", id, workspace))?) == scope)?;
    let root = filesystem::workspace_root(Path::new(workspace)).map_err(|_| Error::Invalid)?;
    let root = root.to_str().ok_or(Error::Invalid)?;
    let database = Path::new(db.path().ok_or(Error::Invalid)?);
    let location = crate::workspace::WorkspaceLocation::new(workspace.into(), project.to_owned())
        .and_then(|location| location.with_profile(database, id))
        .map_err(|_| Error::Invalid)?;
    let tx = db.transaction()?;
    let now = i64::try_from(now_ms()?).map_err(|_| Error::Clock)?;
    let mut keys = tx.prepare(
        "SELECT f.rowid, json_extract(f.identity,'$[3]'), json_extract(f.identity,'$[4]'),
                f.updated
         FROM delivery_flow f
         WHERE f.rowid>? AND json_extract(f.identity,'$[0]')=?
         AND json_extract(f.identity,'$[1]')=? AND json_extract(f.identity,'$[2]')=?
         ORDER BY f.rowid LIMIT ?",
    )?;
    let mut cursor = keys.query(params![after, id, root, project, PAGE + 1])?;
    let identity = std::cell::OnceCell::new();
    let mut rows = Vec::new();
    let mut last = after;
    while let Some(key) = cursor.next()? {
        if rows.len() == usize::from(PAGE) {
            return Ok(Reply::Overview { rows, next: last });
        }
        last = key.get(0)?;
        let directory: String = key.get(1)?;
        let path: String = key.get(2)?;
        let file = crate::documents::FileSelection {
            project_path: project,
            directory: &directory,
            path: &path,
        };
        // A missing or unreadable sidecar must not turn a previous approval into a match.
        let mut verified_revision = None;
        let status = location.rule_file(&file).and_then(|rules| {
            if !rules.exists() {
                return Ok(None);
            }
            let project = identity
                .get_or_init(|| crate::applicable::project::identify(&location.root, &|| false))
                .as_ref()
                .map_err(|_| crate::workspace::WorkspaceError::InvalidPath)?;
            let input = location.rule_input_for(&file, project.clone())?;
            let status = rules.selection.verification(&input.revision);
            if status == Verification::Verified {
                verified_revision = Some(rules.selection.revision(&input.revision));
            }
            Ok(Some(status))
        });
        use crate::applicable::Verification;
        let reason = match status {
            Ok(None) => "saved",
            Ok(Some(Verification::Verified)) => "matched",
            Ok(Some(Verification::Pending)) => "pending",
            Ok(Some(Verification::Missing)) => "manual",
            Ok(Some(Verification::Stale)) | Err(_) => "staleRules",
        };
        let mut row = OverviewRow {
            directory,
            path,
            job: None,
            stage: if reason == "saved" {
                "requirement"
            } else {
                "rules"
            },
            reason,
            done: 0,
            total: 0,
            version: 0,
            updated: key.get(3)?,
        };
        let target = hash(serde_json::to_vec(&(
            scope,
            &row.directory,
            &row.path,
            project,
        ))?);
        summarize(
            &tx,
            scope,
            &target,
            now,
            &mut row,
            verified_revision.as_deref(),
        )?;
        if reason != "matched"
            && row.reason != reason
            && !matches!(
                row.reason,
                "blocker" | "failed" | "expired" | "running" | "delivered"
            )
        {
            row.stage = "rules";
            row.reason = if reason == "pending" {
                "pending"
            } else {
                "staleRules"
            };
            row.version = 0;
            row.done = 0;
            row.total = 0;
            row.job = None;
        }
        if !matches!(row.reason, "running" | "blocker" | "failed" | "pending")
            && super::delivery::paused(&tx, scope, &target)?
        {
            row.reason = "paused";
        }
        rows.push(row);
    }
    Ok(Reply::Overview { rows, next: 0 })
}

fn activity(state: &str) -> Result<Option<&'static str>> {
    Ok(match Status::parse(state).ok_or(Error::Invalid)? {
        Status::Queued | Status::Running | Status::Cancelling => Some("running"),
        Status::Failed => Some("failed"),
        Status::Interrupted => Some("interrupted"),
        Status::Succeeded => None,
    })
}

pub(super) fn summarize(
    tx: &Transaction,
    scope: &str,
    target: &str,
    now: i64,
    row: &mut OverviewRow,
    rules_revision: Option<&str>,
) -> Result<()> {
    let plan = hash(format!("task-plan:{target}"));
    let input = tx
        .query_row(
            "SELECT s.target,j.state,
                    s.candidate IS NOT NULL AND (s.expires>=? OR s.intent IS NOT NULL),s.reviewed,j.id
             FROM solution_runs s JOIN agent_jobs j ON j.id=s.job
             WHERE j.scope=? AND s.target IN (?,?) ORDER BY j.ordinal DESC LIMIT 1",
            params![now, scope, target, plan],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, bool>(3)?,
                    r.get::<_,String>(4)?,
                ))
            },
        )
        .optional()?;
    if let Some((key, state, available, reviewed, job)) = input {
        row.stage = if key == plan { "taskPlan" } else { "solution" };
        if let Some(reason) = activity(&state)? {
            if reason == "running" {
                row.job = Some(job);
            }
            row.reason = reason;
            return Ok(());
        }
        if !reviewed {
            if available {
                row.job = Some(job);
            }
            row.reason = if available { "candidate" } else { "expired" };
            return Ok(());
        }
        row.reason = "view";
    }
    let record = tx
        .query_row(
            "SELECT revision,confirmed,json_array_length(body,'$.tasks'),json_extract(body,'$.rulesRevision') FROM coding_plans
         WHERE scope=? AND target=? ORDER BY revision DESC LIMIT 1",
            params![scope, plan],
            |r| {
                Ok((
                    r.get::<_, u32>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, u32>(2)?,
                    r.get::<_,Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((revision, confirmed, total, prior_rules)) = record else {
        return Ok(());
    };
    row.stage = "taskPlan";
    if rules_revision.is_some() && prior_rules.as_deref() != rules_revision {
        row.reason = "stalePlan";
        return Ok(());
    }
    row.reason = "confirm";
    row.total = total;
    let Some(stamp) = confirmed else {
        return Ok(());
    };
    row.updated = row.updated.max(stamp);
    row.stage = "coding";
    row.reason = "select";
    let mut runs = tx.prepare(
        "SELECT c.job,j.state,json_array_length(c.snapshot,'$.steps'),
                json_array_length(c.snapshot,'$.order'),json_extract(c.snapshot,'$.updated')
         FROM coding_runs c JOIN agent_jobs j ON j.id=c.job WHERE j.scope=? AND c.target=?
         AND json_extract(c.snapshot,'$.spec.revision')=? ORDER BY j.ordinal DESC LIMIT 1",
    )?;
    let mut cursor = runs.query(params![scope, target, revision])?;
    let Some(run) = cursor.next()? else {
        return Ok(());
    };
    let id: String = run.get(0)?;
    row.done = run.get(2)?;
    row.total = run.get(3)?;
    row.updated = row.updated.max(run.get(4)?);
    if let Some(reason) = activity(&run.get::<_, String>(1)?)? {
        row.reason = reason;
        return Ok(());
    }
    let (version, report) = tx
        .query_row(
            "SELECT version,body FROM review_pages
             WHERE run=? ORDER BY version DESC LIMIT 1",
            [&id],
            |r| Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
        .unwrap_or_else(|| (1, String::new()));
    row.version = version;
    let published:Option<i64>=tx.query_row("SELECT json_extract(body,'$.release.published') FROM delivery_state WHERE scope=? AND target=? AND json_extract(body,'$.release.run')=? AND json_extract(body,'$.release.version')=?",params![scope,target,id,version],|r|r.get(0)).optional()?.flatten();
    if let Some(at) = published {
        row.updated = row.updated.max(at);
        row.stage = "delivery";
        row.reason = "delivered";
        return Ok(());
    }

    let review = tx
        .query_row(
            "SELECT j.state FROM review_jobs r JOIN agent_jobs j ON j.id=r.job
         WHERE j.scope=? AND r.run=? AND r.version=? ORDER BY j.ordinal DESC LIMIT 1",
            params![scope, id, version],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    row.reason = if let Some(reason) = review.as_deref().map(activity).transpose()?.flatten() {
        reason
    } else if !report.is_empty() && coding::review::has_blocker(&report)? {
        "blocker"
    } else {
        "review"
    };
    Ok(())
}
