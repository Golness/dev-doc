//! One leased step per task. Only a clean receipt may advance the private overlay.
use super::{
    Command, Error, Job, Plan, Reply, Result, Status, check, dispatch, hash, load, planning,
    require, solutions,
};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

pub(super) mod review;
pub(super) const RECIPE: &str = "coding.v1";
pub(super) const MAX_STEPS: usize = 128;
const BUDGET: usize = 512 * 1024;
const PATCH_LIMIT: usize = 384 * 1024;

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Spec {
    revision: u32,
    version: String,
    policy: String,
    backend: String,
    selected: Vec<String>,
    files: BTreeMap<String, Option<String>>,
    resume: Option<String>,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Change {
    Read,
    Review {
        request: review::Request,
    },
    Preview {
        spec: Spec,
    },
    Start {
        spec: Spec,
        digest: String,
        key: String,
        session: String,
    },
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct File {
    path: String,
    before: Option<String>,
    after: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Group {
    codes: Vec<String>,
    path: String,
    line: usize,
    kind: String,
    detail: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    path: String,
    start: usize,
    end: usize,
}
fn validate_groups<'a>(
    groups: &'a [Group],
    codes: &[String],
    files: &[File],
    sources: &[Source],
) -> Result<HashSet<&'a str>> {
    let mut covered = HashSet::new();
    let read: HashSet<_> = codes.iter().collect();
    check(read.len() == codes.len() && groups.len() <= 4096)?;
    for g in groups {
        let file = files.iter().find(|f| f.path == g.path);
        check(g.line > 0 && g.line <= u32::MAX as usize)?;
        let anchored = if g.kind == "existing" {
            file.is_none()
                && sources.iter().any(|s| {
                    s.path == g.path && s.start > 0 && s.start <= g.line && s.end >= g.line
                })
        } else {
            file.is_some_and(|f| {
                f.after
                    .lines()
                    .nth(g.line - 1)
                    .is_some_and(|s| !s.trim().is_empty())
            })
        };
        check(
            anchored
                && matches!(g.kind.as_str(), "applied" | "test" | "outside" | "existing")
                && !g.detail.trim().is_empty()
                && g.detail.len() <= 1024
                && !g.detail.contains('\0')
                && !g.codes.is_empty()
                && g.codes.iter().collect::<HashSet<_>>().len() == g.codes.len()
                && g.codes.iter().all(|c| read.contains(c)),
        )?;
        covered.extend(g.codes.iter().map(String::as_str));
    }
    Ok(covered)
}
#[derive(Deserialize, Serialize)]
struct Checkpoint {
    groups: Vec<Group>,
    task: String,
    summary: String,
    codes: Vec<String>,
    paths: Vec<String>,
    digest: String,
    tokens: Option<u32>,
}
#[derive(Deserialize, Serialize)]
struct Run {
    spec: Spec,
    order: Vec<String>,
    files: Vec<File>,
    steps: Vec<Checkpoint>,
    started: u64,
    updated: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    sources: Vec<Source>,
    groups: Vec<Group>,
    selection: Vec<String>,
    reference: String,
    task: String,
    parent: Option<String>,
    summary: String,
    codes: Vec<String>,
    files: Vec<File>,
    tokens: Option<u32>,
}

fn latest(tx: &Transaction, scope: &str, target: &str, now: u64) -> Result<Option<(Job, String)>> {
    let row: Option<(String, String)> = tx
        .query_row(
            "SELECT j.id,c.snapshot FROM coding_runs c JOIN agent_jobs j ON j.id=c.job
             WHERE j.scope=? AND c.target=? ORDER BY j.ordinal DESC LIMIT 1",
            params![scope, target],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((id, body)) = row else {
        return Ok(None);
    };
    let mut job = load(tx, scope, &id)?;
    job.expire(tx, now)?;
    Ok(Some((job, body)))
}
fn order(
    tx: &Transaction,
    scope: &str,
    target: &str,
    spec: &Spec,
    now: u64,
) -> Result<Vec<String>> {
    check(
        solutions::digest(&spec.version)
            && solutions::digest(&spec.policy)
            && super::valid(&spec.backend)
            && (1..=MAX_STEPS).contains(&spec.selected.len())
            && (1..=32).contains(&spec.files.len())
            && spec.files.values().flatten().all(|s| solutions::digest(s))
            && spec
                .files
                .keys()
                .map(|p| p.to_lowercase())
                .collect::<HashSet<_>>()
                .len()
                == spec.files.len(),
    )?;
    // Design and plan drafts have separate identities. Either one can make a run stale.
    let plan = hash(format!("task-plan:{target}"));
    for key in [target, plan.as_str()] {
        let Reply::Solution { job, candidate, .. } = solutions::latest(tx, scope, key, None, now)?
        else {
            return Err(Error::Conflict);
        };
        require(job.is_none_or(|v| v.terminal) && candidate.is_none())?;
    }
    planning::coding_order(
        tx,
        scope,
        &plan,
        &spec.version,
        spec.revision,
        &spec.selected,
        &spec.files.keys().cloned().collect::<Vec<_>>(),
    )
}

/// Match the immutable plan target of the active writer, including repair leases.
pub(super) fn active_writer(tx: &Transaction, scope: &str, plan: &str) -> Result<Option<String>> {
    let writers = crate::adapters::sqlite::writers(
        tx,
        scope,
        [
            Status::Queued.as_str(),
            Status::Running.as_str(),
            Status::Cancelling.as_str(),
        ],
    )?;
    Ok(writers
        .into_iter()
        .find_map(|(id, target)| (hash(format!("task-plan:{target}")) == plan).then_some(id)))
}

fn check_writer(tx: &Transaction, scope: &str, now: u64) -> Result<()> {
    for (id, _) in crate::adapters::sqlite::writers(
        tx,
        scope,
        [
            Status::Queued.as_str(),
            Status::Running.as_str(),
            Status::Cancelling.as_str(),
        ],
    )? {
        let mut active = load(tx, scope, &id)?;
        active.expire(tx, now)?;
        if !active.status.is_terminal() {
            return Err(Error::Busy);
        }
    }
    Ok(())
}
pub(super) fn operate(
    tx: &Transaction,
    scope: &str,
    instance: &str,
    target: &str,
    change: &str,
    now: u64,
) -> Result<Reply> {
    check(solutions::digest(target) && change.len() <= 64 * 1024)?;
    let cmd: Change = serde_json::from_str(change).map_err(|_| Error::Invalid)?;
    let prior = latest(tx, scope, target, now)?;
    let (spec, start) = match cmd {
        Change::Review { request } => {
            return review::operate(tx, scope, instance, target, request, now);
        }
        Change::Read => {
            let (job, data) = match prior {
                None => (None, None),
                Some((job, data)) => (Some(job.snapshot(tx, None)?), Some(data)),
            };
            return Ok(Reply::Coding { job, data });
        }
        Change::Preview { spec } => (spec, None),
        Change::Start {
            spec,
            digest,
            key,
            session,
        } => (spec, Some((digest, key, session))),
    };
    if let Some((job, _)) = &prior {
        review::idle(tx, scope, &job.id, now)?;
    }
    let order = order(tx, scope, target, &spec, now)?;
    let digest = hash(serde_json::to_vec(&(scope, target, &spec, &order))?);
    let mut run = Run {
        spec,
        order,
        steps: vec![],
        files: vec![],
        started: now,
        updated: now,
    };
    if let Some(source) = &run.spec.resume {
        let (job, data) = prior.as_ref().ok_or(Error::Conflict)?;
        require(
            &job.id == source
                && matches!(job.status, Status::Failed | Status::Interrupted)
                && !job.blocked,
        )?;
        let mut old: Run = serde_json::from_str(data)?;
        old.spec.resume.clone_from(&run.spec.resume);
        require(
            old.spec == run.spec
                && old.order == run.order
                && !old.steps.is_empty()
                && old.steps.len() < old.order.len(),
        )?;
        run.files = old.files;
        run.steps = old.steps;
    }
    let Some((expected, key, session)) = start else {
        return Ok(Reply::Coding {
            job: None,
            data: Some(
                serde_json::json!({"digest":digest,"order":run.order,"completed":run.steps.len()})
                    .to_string(),
            ),
        });
    };
    if key.starts_with("flow:") {
        super::delivery::admit(tx, scope, target, &key)?;
    }
    require(expected == digest)?;
    let reference = hash(format!("{digest}:{key}"));
    let inputs = run
        .order
        .iter()
        .skip(run.steps.len())
        .map(|task| format!("{reference}.{task}"))
        .collect();
    let plan = Plan {
        recipe: RECIPE.into(),
        session,
        inputs,
        reduce: false,
        max_runs: 1,
    };
    let reply = dispatch(
        tx,
        scope,
        instance,
        Command::Create {
            key,
            plan,
            flow: None,
        },
        now,
    )?;
    let Reply::Snapshot(job) = &reply else {
        return Err(Error::Conflict);
    };
    let registered: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM coding_runs WHERE job=?)",
        [&job.id],
        |r| r.get(0),
    )?;
    if !registered {
        check_writer(tx, scope, now)?;
        super::delivery::start_batch(
            tx,
            scope,
            target,
            run.spec.revision,
            &run.spec.version,
            &run.spec.selected,
        )?;
        tx.execute(
            "INSERT INTO coding_runs(job,target,snapshot) VALUES(?,?,?)",
            params![job.id, target, serde_json::to_string(&run)?],
        )?;
    }
    Ok(reply)
}

fn apply(run: &mut Run, summary: &str, codes: &[String], files: Vec<File>) -> Result<Vec<String>> {
    check(
        (1..=32).contains(&files.len())
            && !summary.trim().is_empty()
            && summary.len() <= 2048
            && codes.len() <= 4096
            && codes.iter().all(|c| {
                super::valid(c)
                    && c.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            }),
    )?;
    let mut paths = Vec::new();
    for file in files {
        let path = &file.path;
        let base = run.spec.files.get(path).ok_or(Error::Invalid)?;
        check(
            !paths.contains(path)
                && !file.after.trim().is_empty()
                && file.after.len() <= PATCH_LIMIT
                && !file.after.contains('\0')
                && file.before.as_ref() != Some(&file.after)
                && !file
                    .after
                    .lines()
                    .any(|l| l.starts_with("<<<<<<< ") || l.starts_with(">>>>>>> ")),
        )?;
        paths.push(path.clone());
        if let Some(previous) = run.files.iter_mut().find(|p| p.path == *path) {
            require(
                file.before.as_ref() == Some(&previous.after)
                    && previous.before.as_ref() != Some(&file.after),
            )?;
            previous.after = file.after;
        } else {
            require(&file.before.as_ref().map(hash) == base)?;
            run.files.push(file);
        }
    }
    Ok(paths)
}

/// Recompute the changed set, original hashes and parent inside the lease transaction.
pub(super) fn store(tx: &Transaction, id: &str, data: &str, reference: &str) -> Result<String> {
    check(data.len() <= PATCH_LIMIT)?;
    let proposal: Proposal = serde_json::from_str(data).map_err(|_| Error::Invalid)?;
    let (scope, target, body): (String, String, String) = tx.query_row(
        "SELECT j.scope,c.target,c.snapshot FROM coding_runs c
         JOIN agent_jobs j ON j.id=c.job WHERE c.job=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let mut run: Run = serde_json::from_str(&body)?;
    let now = super::now_ms()?;
    require(
        proposal.reference == reference
            && run.order.get(run.steps.len()) == Some(&proposal.task)
            && proposal.parent.as_ref() == run.steps.last().map(|v| &v.digest)
            && order(tx, &scope, &target, &run.spec, now)? == run.order,
    )?;
    let covered = validate_groups(
        &proposal.groups,
        &proposal.codes,
        &proposal.files,
        &proposal.sources,
    )?;
    planning::verify_coverage(
        tx,
        &scope,
        &hash(format!("task-plan:{target}")),
        &proposal.task,
        run.steps.len() + 1 == run.order.len(),
        &proposal.selection,
        &covered,
    )?;
    let patch = serde_json::to_string(&proposal.files)?;
    let paths = apply(&mut run, &proposal.summary, &proposal.codes, proposal.files)?;
    let digest = hash(data);
    run.steps.push(Checkpoint {
        task: proposal.task,
        groups: proposal.groups,
        summary: proposal.summary,
        paths,
        codes: proposal.codes,
        digest: digest.clone(),
        tokens: proposal.tokens,
    });
    run.updated = now;
    let updated = serde_json::to_string(&run)?;
    check(updated.len() <= BUDGET)?;
    tx.execute(
        "INSERT INTO coding_checkpoints(job,position,digest,patch) VALUES(?,?,?,?)",
        params![
            id,
            u32::try_from(run.steps.len()).map_err(|_| Error::Invalid)?,
            digest,
            patch
        ],
    )?;
    tx.execute(
        "UPDATE coding_runs SET snapshot=? WHERE job=?",
        params![updated, id],
    )?;
    Ok(digest)
}
