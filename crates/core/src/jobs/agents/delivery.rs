//! A requirement owns its intent and draft selections. Authority never lives in SQLite.
mod release;
use super::{
    Error, FlowTarget, OverviewRow, Reply, Result, check, hash, overview, planning, require,
    solutions,
};
use crate::{adapters::sqlite, workspace::WorkspaceLocation};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Facts {
    version: String,
    demand: String,
    design: String,
    rules: String,
    source: String,
    policy: String,
    matched: bool,
    has_demand: bool,
    has_design: bool,
    compatible: bool,
    ready: bool,
    #[serde(default)]
    document: String,
}
#[derive(Serialize, Deserialize)]
struct Batch {
    id: u32,
    revision: u32,
    version: String,
    selected: Vec<String>,
    order: Vec<String>,
}
#[derive(Serialize, Deserialize)]
struct Event {
    action: String,
    at: u64,
    plan: u32,
    version: String,
}
#[derive(Default, Serialize, Deserialize)]
struct State {
    revision: u32,
    automatic: bool,
    paused: bool,
    #[serde(default)]
    release: Option<release::Release>,
    prior: Option<Facts>,
    drafts: Vec<Batch>,
    #[serde(default)]
    events: Vec<Event>,
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Authority {
    #[default]
    Draft,
    Adopt,
    Confirm,
    Code,
    Review,
    Repair,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Change {
    Inspect,
    Take,
    Pause,
    Resume,
    Auto {
        #[serde(default)]
        through: Authority,
    },
    Step,
    Draft {
        plan: u32,
        selected: Vec<String>,
    },
    Drop {
        id: u32,
    },
    PrepareRelease {
        library: String,
        run: String,
        version: u32,
    },
    Publish {
        library: String,
        commit: String,
        approved: bool,
        checks: bool,
    },
    History {
        run: String,
        version: u32,
    },
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    revision: u32,
    facts: Facts,
    change: Change,
}
fn read(tx: &Transaction, scope: &str, target: &str) -> Result<State> {
    let body: Option<String> = tx
        .query_row(
            "SELECT body FROM delivery_state WHERE scope=? AND target=?",
            params![scope, target],
            |r| r.get(0),
        )
        .optional()?;
    Ok(match body {
        Some(raw) => serde_json::from_str(&raw)?,
        None => State::default(),
    })
}
fn write(tx: &Transaction, scope: &str, target: &str, state: &mut State) -> Result<()> {
    state.revision = state.revision.checked_add(1).ok_or(Error::Conflict)?;
    tx.execute("INSERT INTO delivery_state(scope,target,body) VALUES(?,?,?) ON CONFLICT(scope,target) DO UPDATE SET body=excluded.body",params![scope,target,serde_json::to_string(state)?])?;
    Ok(())
}
pub(super) fn paused(tx: &Transaction, scope: &str, target: &str) -> Result<bool> {
    Ok(tx
        .query_row(
            "SELECT json_extract(body,'$.paused') FROM delivery_state WHERE scope=? AND target=?",
            params![scope, target],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(false))
}
pub(super) fn admit(tx: &Transaction, scope: &str, target: &str, key: &str) -> Result<()> {
    let state = read(tx, scope, target)?;
    require(!state.paused)?;
    // A mode change between preflight and admission invalidates queued continuations.
    if let Some(s) = key.strip_prefix("flow:") {
        require(
            state.automatic
                && s.split_once(':')
                    .is_some_and(|(rev, _)| rev == state.revision.to_string()),
        )?;
    }
    Ok(())
}
pub(super) fn batch_paused(tx: &Transaction, scope: &str, id: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM coding_runs r JOIN delivery_state d
         ON d.scope=? AND d.target=r.target WHERE r.job=? AND json_extract(d.body,'$.paused'))",
        params![scope, id],
        |r| r.get(0),
    )?)
}
pub(super) fn start_batch(
    tx: &Transaction,
    scope: &str,
    target: &str,
    revision: u32,
    version: &str,
    selected: &[String],
) -> Result<()> {
    let mut state = read(tx, scope, target)?;
    require(!state.paused)?;
    let n = state.drafts.len();
    state
        .drafts
        .retain(|b| b.revision != revision || b.version != version || b.selected != selected);
    if state.drafts.len() != n {
        write(tx, scope, target, &mut state)?;
    }
    Ok(())
}
fn history(tx: &Transaction, scope: &str, target: &str, id: &str, version: u32) -> Result<Reply> {
    check(version > 0)?;
    let (raw, page): (String, Option<String>) = tx
        .query_row(
            "SELECT c.snapshot,p.body FROM coding_runs c JOIN agent_jobs j ON j.id=c.job
 LEFT JOIN review_pages p ON p.run=c.job AND p.version=?
 WHERE j.scope=? AND c.target=? AND c.job=?",
            params![version, scope, target, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error::Conflict)?;
    let mut run: Value = serde_json::from_str(&raw)?;
    let mut threads = json!([]);
    if let Some(body) = page {
        let mut p: Value = serde_json::from_str(&body)?;
        run["files"] = p["files"].take();
        threads = p["threads"].take();
    } else {
        require(version == 1)?;
    }
    Ok(Reply::Delivery {
        data: json!({"run":run,"threads":threads}).to_string(),
    })
}
fn runs(tx: &Transaction, scope: &str, target: &str) -> Result<Vec<Value>> {
    let mut query=tx.prepare("SELECT c.job,j.state,json_extract(c.snapshot,'$.spec.revision'),
 json_array_length(c.snapshot,'$.steps'),json_array_length(c.snapshot,'$.order'),
 json_extract(c.snapshot,'$.updated'),COALESCE((SELECT max(version) FROM review_pages WHERE run=c.job),1)
 FROM coding_runs c JOIN agent_jobs j ON j.id=c.job WHERE j.scope=? AND c.target=? ORDER BY j.ordinal DESC LIMIT 100")?;
    let rows = query.query_map(params![scope, target], |r| {
        Ok(json!({
            "id":r.get::<_,String>(0)?, "status":r.get::<_,String>(1)?,
            "revision":r.get::<_,u32>(2)?, "done":r.get::<_,u32>(3)?,
            "total":r.get::<_,u32>(4)?, "updated":r.get::<_,i64>(5)?,
            "version":r.get::<_,u32>(6)?, "review":null
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
fn changes(old: Option<&Facts>, f: &Facts) -> Vec<&'static str> {
    let Some(p) = old else { return vec![] };
    [
        ("demand", p.demand != f.demand),
        ("design", p.design != f.design),
        ("rules", p.rules != f.rules),
        ("source", p.source != f.source),
        ("policy", p.policy != f.policy),
    ]
    .into_iter()
    .filter_map(|(key, changed)| changed.then_some(key))
    .collect()
}

pub(super) fn operate(
    tx: &Transaction,
    scope: &str,
    location: FlowTarget,
    raw: &str,
    now: u64,
) -> Result<Reply> {
    let FlowTarget {
        id,
        workspace,
        project,
        directory,
        path,
    } = location;
    check(raw.len() <= 32768 && hash(serde_json::to_vec(&("owner", &id, &workspace))?) == scope)?;
    let target = hash(serde_json::to_vec(&(scope, &directory, &path, &project))?);
    let plan = hash(format!("task-plan:{target}"));
    let root = WorkspaceLocation::new(workspace.into(), project.clone())
        .and_then(|location| {
            location.with_profile(std::path::Path::new(tx.path().unwrap_or_default()), &id)
        })
        .map_err(|_| Error::Invalid)?;
    let key = root
        .requirement_key(&id, &directory, &path)
        .map_err(|_| Error::Invalid)?;
    let Request {
        revision,
        facts,
        change,
    } = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
    check(
        [
            &facts.version,
            &facts.demand,
            &facts.design,
            &facts.rules,
            &facts.source,
            &facts.policy,
            &facts.document,
        ]
        .into_iter()
        .all(|s| solutions::digest(s)),
    )?;
    if let Change::History { run, version } = change {
        return history(tx, scope, &target, &run, version);
    }
    let mut state = read(tx, scope, &target)?;
    let file = crate::documents::FileSelection {
        project_path: &project,
        directory: &directory,
        path: &path,
    };
    let ready = facts.ready
        && root
            .rule_matches(&file, &facts.document, &facts.rules)
            .map_err(|_| Error::Conflict)?;
    let writer = super::coding::active_writer(tx, scope, &plan)?;
    let mut row = OverviewRow {
        directory: directory.clone(),
        path: path.clone(),
        stage: "requirement",
        reason: "saved",
        done: 0,
        total: 0,
        version: 0,
        job: None,
        updated: 0,
    };
    overview::summarize(
        tx,
        scope,
        &target,
        i64::try_from(now).map_err(|_| Error::Clock)?,
        &mut row,
        ready.then_some(&facts.rules),
    )?;
    let approved = planning::approved(tx, scope, &plan, &facts.version)?;
    let (rev, confirmed, current, task_count) = tx
        .query_row(
            "SELECT revision,confirmed IS NOT NULL,json_extract(body,'$.version')=? AND json_extract(body,'$.rulesRevision')=?,json_array_length(body,'$.tasks')
         FROM coding_plans WHERE scope=? AND target=? ORDER BY revision DESC LIMIT 1",
            params![facts.version,facts.rules, scope, plan],
            |r| {
                Ok((
                    r.get::<_, u32>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, bool>(2)?, r.get::<_,u32>(3)?,
                ))
            },
        )
        .optional()?
        .unwrap_or_default();
    let mut impact = changes(state.prior.as_ref(), &facts);
    let trace = root.trace_target(&directory).map_err(|_| Error::Conflict)?;
    let git = crate::adapters::git::Git {
        cancelled: &|| false,
    };
    // A committed ref can outlive an interrupted SQLite receipt transaction.
    if let Some(prior) = state.release.as_mut()
        && prior.published.is_none()
        && if let Some(source) = &trace {
            prior.branch == source.destination()
                && git
                    .hotfix_matches(&root.root, &prior.branch, &prior.commit)
                    .map_err(|_| Error::Conflict)?
        } else {
            facts.source == hash(serde_json::to_vec(&(&prior.branch, &prior.commit))?)
                && git
                    .clean_feature(&root.root, &prior.branch, &prior.commit)
                    .is_ok()
        }
    {
        prior.published = Some(now);
        write(tx, scope, &target, &mut state)?;
    }
    let replay = matches!(&change,Change::Publish{commit,approved:true,checks:true,..} if state.release.as_ref().is_some_and(|r|r.commit==*commit && r.published.is_some()));
    let change = if replay { Change::Inspect } else { change };
    let publication = release::Context {
        tx,
        scope,
        target: &target,
        root: &root,
        selection: file,
        facts: &facts,
        now,
    };
    if !matches!(change, Change::Inspect) {
        require(revision == state.revision)?;
        let taking = matches!(change, Change::Take);
        let action = match &change {
            Change::Pause => "pause",
            Change::Resume => "resume",
            Change::Auto { through } => match through {
                Authority::Draft => "auto",
                Authority::Adopt => "allowAdopt",
                Authority::Confirm => "allowConfirm",
                Authority::Code => "allowCode",
                Authority::Review => "allowReview",
                Authority::Repair => "allowRepair",
            },
            Change::Step => "step",
            Change::Draft { .. } => "draft",
            Change::Drop { .. } => "drop",
            Change::Take => "take",
            Change::PrepareRelease { .. } => "prepareRelease",
            Change::Publish { .. } => "publish",
            _ => return Err(Error::Invalid),
        };
        state.events.insert(
            0,
            Event {
                action: action.to_owned(),
                at: now,
                plan: rev,
                version: facts.version.clone(),
            },
        );
        state.events.truncate(100);
        match change {
            Change::Pause => state.paused = true,
            Change::Resume => {
                require(state.paused && facts.matched && facts.has_demand)?;
                state.paused = false;
            }
            Change::Auto { .. } => {
                require(facts.matched && facts.has_demand && !state.paused)?;
                state.automatic = true;
            }
            Change::Step => state.automatic = false,
            Change::Draft {
                plan: revision,
                selected,
            } => {
                require(state.drafts.len() < 16 && facts.matched && facts.compatible)?;
                let order = planning::coding_order(
                    tx,
                    scope,
                    &plan,
                    &facts.version,
                    revision,
                    &selected,
                    &[],
                )?;
                require(
                    !state
                        .drafts
                        .iter()
                        .any(|b| b.revision == revision && b.selected == selected),
                )?;
                state.drafts.push(Batch {
                    id: state.revision.checked_add(1).ok_or(Error::Conflict)?,
                    revision,
                    version: facts.version.clone(),
                    selected,
                    order,
                });
            }
            Change::Drop { id } => {
                let n = state.drafts.len();
                state.drafts.retain(|b| b.id != id);
                require(n > state.drafts.len())?;
            }
            Change::PrepareRelease {
                run,
                version,
                library,
            } => {
                require(
                    ready
                        && approved
                        && confirmed
                        && current
                        && writer.is_none()
                        && !state.paused
                        && facts.matched
                        && facts.compatible
                        && version > 0,
                )?;
                let new = publication.prepare(&run, version, None, &library)?;
                state.release = Some(new);
            }
            Change::Publish {
                commit,
                library,
                approved: yes,
                checks,
            } => {
                require(
                    yes && checks
                        && ready
                        && approved
                        && confirmed
                        && current
                        && writer.is_none()
                        && !state.paused
                        && facts.matched
                        && facts.compatible,
                )?;
                let old = state.release.as_ref().ok_or(Error::Conflict)?;
                require(old.commit == commit && old.published.is_none())?;
                state.release =
                    Some(publication.prepare(&old.run, old.version, Some(old), &library)?);
                state.automatic = false;
            }
            Change::Take => {
                require(facts.matched && facts.has_demand)?;
                impact.clear();
            }
            _ => return Err(Error::Invalid),
        }
        if state.prior.is_none() || taking {
            state.prior = Some(facts.clone());
        }
        sqlite::track_flow(tx, &key)?;
        write(tx, scope, &target, &mut state)?;
    }
    let next = if row.reason == "delivered" {
        "delivered"
    } else if !facts.has_demand || !facts.matched {
        "requirement"
    } else if row.reason == "running" {
        "running"
    } else if state.paused {
        "paused"
    } else if !ready {
        "rules"
    } else if matches!(
        row.reason,
        "candidate" | "expired" | "failed" | "interrupted"
    ) && row.stage == "solution"
    {
        "solutionDecision"
    } else if !facts.has_design {
        "solution"
    } else if !facts.compatible {
        "incompatible"
    } else if !approved {
        "approve"
    } else if matches!(
        row.reason,
        "candidate" | "expired" | "failed" | "interrupted"
    ) && row.stage == "taskPlan"
    {
        "planDecision"
    } else if rev == 0 {
        "plan"
    } else if !current {
        "stale"
    } else if !confirmed {
        "confirm"
    } else if row.stage == "coding" && row.reason != "select" {
        "coding"
    } else {
        "select"
    };
    let mut history = runs(tx, scope, &target)?;
    if let Some(row) = history.first_mut()
        && current
        && ready
        && confirmed
        && row["revision"] == rev
        && row["status"] == "succeeded"
    {
        row["review"] = super::coding::review::summary(
            tx,
            row["id"].as_str().ok_or(Error::Invalid)?,
            row["total"] != task_count,
            &facts.rules,
        )?;
    }
    let mut data = json!({
        "release":state.release, "writer":writer,"revision":state.revision, "paused":state.paused, "automatic":state.automatic,
        "drafts":state.drafts, "impact":impact, "events":state.events, "ready":ready,
        "next":next, "stage":row.stage, "reason":row.reason,"plan":rev,
        "approved":approved, "current":current, "confirmed":confirmed,
        "runs":history
    });
    if let Some(source) = trace {
        let mut moved = false;
        if let Some(prior) = &state.release
            && prior.published.is_some()
        {
            moved = !git
                .hotfix_matches(&root.root, &prior.branch, &prior.commit)
                .map_err(|_| Error::Conflict)?;
        }
        data["destination"] = json!({"branch":source.destination(), "moved":moved});
    }
    Ok(Reply::Delivery {
        data: data.to_string(),
    })
}
