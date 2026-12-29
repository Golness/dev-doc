//! Current draft and immutable confirmations are owned by the agent store.
//! A fresh split can propose changes but never overwrite human work.
use super::{Error, Reply, Result, check, hash, require, solutions};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub(super) const RECIPE: &str = "task-plan.v1";
const MAX_BYTES: usize = 192 * 1024;
const MAX_TASKS: usize = 128;
const HISTORY_LIMIT: u32 = 100;
const ID_LENGTH: usize = 64;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Point {
    title: String,
    lines: Vec<u32>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Section {
    title: String,
    line: u32,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Evidence {
    path: String,
    start: u32,
    end: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    digest: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Task {
    id: String,
    title: String,
    goal: String,
    scope: String,
    acceptance: String,
    coordination: String,
    points: Vec<usize>,
    sections: Vec<usize>,
    sources: Vec<usize>,
    rule_refs: Vec<usize>,
    depends_on: Vec<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Suspect {
    index: usize,
    source: usize,
    reason: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Plan {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    anchors: Vec<String>,
    reference: String,
    version: String,
    head: String,
    branch: String,
    backend: String,
    roots: Vec<String>,
    tokens: Option<u32>,
    rules_revision: String,
    library: String,
    rule_count: usize,
    batch_refs: Vec<usize>,
    suspects: Vec<Suspect>,
    supplemental: Vec<String>,
    base: u32,
    points: Vec<Point>,
    sections: Vec<Section>,
    evidence: Vec<Evidence>,
    tasks: Vec<Task>,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Change {
    Read { history: Option<u32> },
    Approve,
    Save { revision: u32, tasks: Vec<Task> },
    Confirm { revision: u32 },
    Revise { revision: u32 },
    Keep { revision: u32, id: String },
    Replace { revision: u32, id: String },
}
fn nonempty(text: &str) -> bool {
    !text.trim().is_empty() && !text.contains('\0') && text.len() <= 4096
}
fn references(values: &[usize], len: usize) -> bool {
    !values.is_empty()
        && values.len() <= len
        && values.iter().all(|&n| n > 0 && n <= len)
        && values.iter().collect::<HashSet<_>>().len() == values.len()
}
fn validate(plan: &Plan, confirm: bool) -> Result<()> {
    check(
        (plan.anchors.is_empty()
            || (plan.anchors.len() == plan.points.len() + plan.sections.len() + 1
                && plan.anchors.iter().all(|h| solutions::digest(h))))
            && solutions::digest(&plan.version)
            && matches!(plan.head.len(), 40 | 64)
            && plan.head.bytes().all(|b| b.is_ascii_hexdigit())
            && nonempty(&plan.branch)
            && nonempty(&plan.backend)
            && (1..=32).contains(&plan.roots.len())
            && (1..=256).contains(&plan.evidence.len())
            && plan.evidence.iter().all(|e| {
                e.start > 0
                    && e.end >= e.start
                    && crate::solution::covered(&e.path, &plan.roots)
                    && e.digest.as_deref().is_none_or(solutions::digest)
            })
            && (1..=MAX_TASKS).contains(&plan.points.len())
            && plan.points.iter().all(|p| {
                nonempty(&p.title) && !p.lines.is_empty() && p.lines.iter().all(|&n| n > 0)
            })
            && (1..=MAX_TASKS).contains(&plan.sections.len())
            && plan
                .sections
                .iter()
                .all(|s| nonempty(&s.title) && s.line > 0)
            && (1..=MAX_TASKS).contains(&plan.tasks.len()),
    )?;
    let index: HashMap<_, _> = plan
        .tasks
        .iter()
        .enumerate()
        .map(|(i, t)| (t.id.as_str(), i))
        .collect();
    check(index.len() == plan.tasks.len())?;
    let mut coverage = HashSet::new();
    let mut incoming = Vec::new();
    let mut edges = vec![Vec::new(); plan.tasks.len()];
    check(solutions::digest(&plan.rules_revision) && plan.rule_count <= 4096)?;
    for (i, t) in plan.tasks.iter().enumerate() {
        check(
            t.id.len() == ID_LENGTH
                && solutions::digest(&t.id)
                && nonempty(&t.title)
                && nonempty(&t.goal)
                && nonempty(&t.scope)
                && nonempty(&t.acceptance)
                && t.coordination.len() <= 4096
                && references(&t.points, plan.points.len())
                && references(&t.sections, plan.sections.len())
                && references(&t.sources, plan.evidence.len())
                && t.rule_refs.iter().all(|&index| index < plan.rule_count)
                && t.rule_refs.iter().collect::<HashSet<_>>().len() == t.rule_refs.len()
                && t.depends_on.iter().collect::<HashSet<_>>().len() == t.depends_on.len(),
        )?;
        coverage.extend(t.points.iter().copied());
        incoming.push(t.depends_on.len());
        for dep in &t.depends_on {
            let from = *index.get(dep.as_str()).ok_or(Error::Invalid)?;
            edges[from].push(i);
        }
    }
    let mut assigned: HashSet<_> = plan
        .tasks
        .iter()
        .flat_map(|t| t.rule_refs.iter().copied())
        .collect();
    check(
        solutions::digest(&plan.library)
            && plan.supplemental.len() <= 4096
            && plan.supplemental.iter().all(|d| solutions::digest(d))
            && plan
                .batch_refs
                .iter()
                .all(|&r| r < plan.rule_count && assigned.insert(r))
            && plan.suspects.iter().all(|s| {
                s.index < plan.rule_count
                    && assigned.insert(s.index)
                    && s.source > 0
                    && s.source <= plan.evidence.len()
                    && nonempty(&s.reason)
                    && s.reason.len() <= 512
            }),
    )?;
    if !confirm {
        return Ok(());
    }
    check(coverage.len() == plan.points.len() && assigned.len() == plan.rule_count)?;
    let mut ready: Vec<_> = incoming
        .iter()
        .enumerate()
        .filter_map(|(i, &n)| (n == 0).then_some(i))
        .collect();
    let mut count = 0;
    while let Some(index) = ready.pop() {
        count += 1;
        for &to in &edges[index] {
            incoming[to] -= 1;
            if incoming[to] == 0 {
                ready.push(to)
            }
        }
    }
    check(count == plan.tasks.len())
}
struct Row {
    revision: u32,
    body: String,
    confirmed: Option<i64>,
}
fn read(tx: &Transaction, scope: &str, target: &str, revision: Option<u32>) -> Result<Option<Row>> {
    Ok(tx.query_row("SELECT revision,body,confirmed FROM coding_plans WHERE scope=?1 AND target=?2 AND (?3 IS NULL OR revision=?3 AND confirmed IS NOT NULL) ORDER BY revision DESC LIMIT 1",
 params![scope,target,revision],|r|Ok(Row{revision:r.get(0)?,body:r.get(1)?,confirmed:r.get(2)?})).optional()?)
}
pub(super) fn approved(tx: &Transaction, scope: &str, target: &str, version: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM planning_inputs WHERE scope=? AND target=? AND version=?)",
        params![scope, target, version],
        |r| r.get(0),
    )?)
}
fn write(
    tx: &Transaction,
    scope: &str,
    target: &str,
    revision: u32,
    plan: &Plan,
    confirmed: Option<i64>,
) -> Result<()> {
    validate(plan, confirmed.is_some())?;
    let body = serde_json::to_string(plan)?;
    check(body.len() <= MAX_BYTES)?;
    let next = revision.checked_add(1).ok_or(Error::Invalid)?;
    tx.execute(
        "DELETE FROM coding_plans WHERE scope=? AND target=? AND confirmed IS NULL",
        params![scope, target],
    )?;
    tx.execute(
        "INSERT INTO coding_plans(scope,target,revision,body,confirmed) VALUES(?,?,?,?,?)",
        params![scope, target, next, body, confirmed],
    )?;
    Ok(())
}

fn parse(body: &str) -> Result<Plan> {
    check(body.len() <= MAX_BYTES)?;
    serde_json::from_str(body).map_err(|_| Error::Invalid)
}

/// Runs before terminal publication, inside the same transaction as the execution receipt.
pub(super) fn store(tx: &Transaction, id: &str, data: &str, inputs: &[String]) -> Result<String> {
    let plan = parse(data)?;
    require(inputs.first() == Some(&plan.reference))?;
    let (scope, target): (String, String) = tx.query_row(
        "SELECT j.scope,s.target FROM solution_runs s JOIN agent_jobs j ON j.id=s.job WHERE j.id=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    require(
        plan.reference
            .split_once('.')
            .is_some_and(|(t, _)| t == target),
    )?;
    validate(&plan, false)?;
    if plan.base == 0
        && read(tx, &scope, &target, None)?.is_none()
        && approved(tx, &scope, &target, &plan.version)?
    {
        write(tx, &scope, &target, 0, &plan, None)?;
        tx.execute("UPDATE solution_runs SET reviewed=1 WHERE job=?", [id])?;
    } else {
        require(
            tx.execute(
                "UPDATE solution_runs SET candidate=? WHERE job=? AND candidate IS NULL",
                params![data, id],
            )? == 1,
        )?;
    }
    Ok(hash(data))
}

fn edit(plan: &mut Plan, mut tasks: Vec<Task>, revision: u32) -> Result<()> {
    // New rows use temporary client handles. Mint persistent IDs in the Worker so a
    // removed identity cannot be reassigned to a different task in a later revision.
    check(tasks.len() <= MAX_TASKS)?;
    let old: HashSet<_> = plan.tasks.iter().map(|t| t.id.as_str()).collect();
    let mut minted = HashMap::new();
    for task in &mut tasks {
        if task.id.starts_with("new-") && task.id.len() <= 128 {
            let id = hash(format!("{}:{revision}:{}", plan.reference, task.id));
            check(
                minted
                    .insert(std::mem::replace(&mut task.id, id.clone()), id)
                    .is_none(),
            )?;
        } else {
            check(old.contains(task.id.as_str()))?
        }
    }
    for task in &mut tasks {
        for dep in &mut task.depends_on {
            if let Some(id) = minted.get(dep) {
                dep.clone_from(id)
            }
        }
    }
    let claimed: HashSet<_> = tasks
        .iter()
        .flat_map(|t| t.rule_refs.iter().copied())
        .collect();
    plan.batch_refs.retain(|r| !claimed.contains(r));
    plan.suspects.retain(|s| !claimed.contains(&s.index));
    plan.tasks = tasks;
    Ok(())
}

pub(super) fn coding_order(
    tx: &Transaction,
    scope: &str,
    target: &str,
    version: &str,
    revision: u32,
    selected: &[String],
    paths: &[String],
) -> Result<Vec<String>> {
    let row = read(tx, scope, target, None)?.ok_or(Error::Conflict)?;
    require(
        row.confirmed.is_some()
            && row.revision == revision
            && approved(tx, scope, target, version)?,
    )?;
    let plan = parse(&row.body)?;
    require(plan.version == version)?;
    validate(&plan, true)?;
    check(
        paths
            .iter()
            .all(|path| crate::solution::editable(path, &plan.roots)),
    )?;
    let mut needed: HashSet<_> = selected.iter().map(String::as_str).collect();
    check(!needed.is_empty() && needed.len() == selected.len())?;
    let index: HashMap<_, _> = plan.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut pending: Vec<_> = needed.iter().copied().collect();
    while let Some(id) = pending.pop() {
        for dep in &index.get(id).ok_or(Error::Invalid)?.depends_on {
            if needed.insert(dep.as_str()) {
                pending.push(dep);
            }
        }
    }
    let mut result = Vec::new();
    while !needed.is_empty() {
        let next = plan
            .tasks
            .iter()
            .find(|t| {
                needed.contains(t.id.as_str())
                    && t.depends_on.iter().all(|d| !needed.contains(d.as_str()))
            })
            .ok_or(Error::Conflict)?;
        needed.remove(next.id.as_str());
        result.push(next.id.clone());
    }
    Ok(result)
}

pub(super) fn operate(
    tx: &Transaction,
    scope: &str,
    target: &str,
    version: &str,
    change: &str,
    now: u64,
) -> Result<Reply> {
    check(solutions::digest(target) && solutions::digest(version) && change.len() <= MAX_BYTES)?;
    let cmd: Change = serde_json::from_str(change).map_err(|_| Error::Invalid)?;
    if !matches!(cmd, Change::Read { .. } | Change::Keep { .. }) {
        super::overview::require_idle(tx, scope, target)?;
    }
    let Reply::Solution {
        job, mut candidate, ..
    } = solutions::latest(tx, scope, target, None, now)?
    else {
        return Err(Error::Invalid);
    };
    let mut history_version = None;
    let replace = matches!(cmd, Change::Replace { .. });
    let live = job.as_ref().is_some_and(|j| !j.terminal);
    match cmd {
        Change::Read { history } => history_version = history,
        Change::Approve => {
            require(!live)?;
            tx.execute("INSERT INTO planning_inputs(scope,target,version) VALUES(?,?,?) ON CONFLICT(scope,target) DO UPDATE SET version=excluded.version",params![scope,target,version])?;
        }
        Change::Keep { revision, id } | Change::Replace { revision, id } => {
            let current = read(tx, scope, target, None)?.map_or(0, |r| r.revision);
            require(current == revision && !live)?;
            let next = parse(candidate.as_deref().ok_or(Error::Conflict)?)?;
            if replace {
                require(
                    approved(tx, scope, target, version)?
                        && next.version == version
                        && next.base == current,
                )?;
                write(tx, scope, target, current, &next, None)?;
            }
            solutions::latest(tx, scope, target, Some((id, "discard".into())), now)?;
            candidate = None;
        }
        Change::Save { revision, .. }
        | Change::Confirm { revision }
        | Change::Revise { revision } => {
            let prior = read(tx, scope, target, None)?.ok_or(Error::Conflict)?;
            let mut plan = parse(&prior.body)?;
            require(
                !live
                    && candidate.is_none()
                    && prior.revision == revision
                    && plan.version == version
                    && approved(tx, scope, target, version)?,
            )?;
            require(prior.confirmed.is_some() == matches!(cmd, Change::Revise { .. }))?;
            let confirmed = matches!(cmd, Change::Confirm { .. })
                .then_some(i64::try_from(now).map_err(|_| Error::Clock)?);
            if let Change::Save { tasks, .. } = cmd {
                edit(&mut plan, tasks, revision)?
            }
            write(tx, scope, target, revision, &plan, confirmed)?;
        }
    }
    let record = read(tx, scope, target, history_version)?;
    require(history_version.is_none() || record.is_some())?;
    let mut history_query=tx.prepare("SELECT revision FROM coding_plans WHERE scope=? AND target=? AND confirmed IS NOT NULL ORDER BY revision DESC LIMIT ?")?;
    let history = history_query
        .query_map(params![scope, target, HISTORY_LIMIT], |row| row.get(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(Reply::TaskPlan {
        job,
        candidate,
        approved: approved(tx, scope, target, version)?,
        revision: record.as_ref().map_or(0, |r| r.revision),
        confirmed: record.as_ref().and_then(|r| r.confirmed),
        record: record.map(|r| r.body),
        history,
    })
}

pub(super) fn verify_coverage(
    tx: &Transaction,
    scope: &str,
    target: &str,
    task: &str,
    last: bool,
    selection: &[String],
    covered: &HashSet<&str>,
) -> Result<()> {
    let row = read(tx, scope, target, None)?.ok_or(Error::Conflict)?;
    let plan = parse(&row.body)?;
    let selected = plan
        .tasks
        .iter()
        .find(|t| t.id == task)
        .ok_or(Error::Invalid)?;
    let present = |i: &usize| {
        selection
            .get(*i)
            .is_some_and(|id| covered.contains(id.as_str()))
    };
    check(
        selection.len() == plan.rule_count
            && selection.windows(2).all(|p| p[0] < p[1])
            && selected.rule_refs.iter().all(present)
            && (!last
                || (plan.batch_refs.iter().all(present)
                    && plan.suspects.iter().all(|s| present(&s.index)))),
    )
}
pub(super) struct PublicationBase {
    pub head: String,
    pub branch: String,
    pub roots: Vec<String>,
    pub tasks: usize,
    pub library: String,
}
pub(super) fn publication(
    tx: &Transaction,
    scope: &str,
    target: &str,
    version: &str,
    rules_revision: &str,
) -> Result<PublicationBase> {
    let row =
        read(tx, scope, &hash(format!("task-plan:{target}")), None)?.ok_or(Error::Conflict)?;
    let plan = parse(&row.body)?;
    require(
        row.confirmed.is_some() && plan.version == version && plan.rules_revision == rules_revision,
    )?;
    Ok(PublicationBase {
        head: plan.head,
        branch: plan.branch,
        roots: plan.roots,
        tasks: plan.tasks.len(),
        library: plan.library,
    })
}
