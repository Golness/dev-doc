//! Durable, scoped agent jobs. A plan contains independent steps and an optional reduction.
//! Only a confirmed disposal permits a result or a retry.
mod coding;
mod delivery;
mod diagnosis;
mod overview;
mod planning;
mod solutions;
fn artifact_recipe(recipe: &str) -> bool {
    matches!(
        recipe,
        diagnosis::RECIPE
            | solutions::RECIPE
            | planning::RECIPE
            | coding::RECIPE
            | coding::review::RECIPE
            | coding::review::REPAIR
    )
}
#[cfg(test)]
mod tests;

use super::JobStatus as Status;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

// Execution leases and persisted deadlines have different lifetimes.
const LEASE_MS: u64 = 45_000;
const JOB_DEADLINE_MS: u64 = 3_600_000;
const RETRY_BASE_MS: u64 = 1000;
const MAX_ATTEMPTS: u32 = 10;
const MAX_INPUTS: usize = 8;
const MAX_CANDIDATE_BYTES: usize = 16 * 1024;
const MAX_ACTIVE_PER_SCOPE: u32 = 256;
const EVENT_PAGE_SIZE: u32 = 64;
const JOB_PAGE_SIZE: u32 = 20;
const MAX_IDENTIFIER_BYTES: usize = 256;
const MAX_RUNS_PER_STEP: u8 = 3;
const JOB_ID_BYTES: u32 = 16;
const TOKEN_HEX_LENGTH: usize = 64;
const STORAGE_BUSY_TIMEOUT: Duration = Duration::from_secs(2);
const CLEANUP_UNKNOWN: &str = "CLEANUP_UNKNOWN";
const CLAIMED_PHASE: &str = "claimed";
const OWNER_LOST_PHASE: &str = "owner_lost";
const DEADLINE_PHASE: &str = "deadline";
const RELEASED_PHASE: &str = "released";
const ACCEPTED_PHASE: &str = "accepted";
const RETRY_WAIT_PHASE: &str = "retry_wait";
const STEP_FAILED_PHASE: &str = "step_failed";
const CLEANUP_UNKNOWN_PHASE: &str = "cleanup_unknown";
const MAX_PROGRESS_REPORTS: u32 = 3;
const REPORT_PHASES: [&str; 3] = ["starting", "executing", "cleaning"];

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("invalid command")]
    Invalid,
    #[error("unknown job")]
    Missing,
    #[error("conflicting command or stale execution")]
    Conflict,
    #[error("queue full")]
    Busy,
    #[error("storage")]
    Storage(#[from] rusqlite::Error),
    #[error("corrupt job")]
    Corrupt(#[from] serde_json::Error),
    #[error("clock unavailable")]
    Clock,
}
type Result<T> = std::result::Result<T, Error>;

/// Only trusted Host code constructs plans. Inputs are immutable references, never executable text.
#[derive(Serialize, Deserialize)]
pub struct Plan {
    pub recipe: String,
    pub session: String,
    pub inputs: Vec<String>,
    pub reduce: bool,
    pub max_runs: u8,
}
pub struct FlowTarget {
    pub id: String,
    pub workspace: String,
    pub project: String,
    pub directory: String,
    pub path: String,
}

pub enum Command {
    TraceCase {
        id: String,
        workspace: String,
        project: String,
        directory: String,
        promote: bool,
    },
    Delivery {
        location: FlowTarget,
        change: String,
    },
    Overview {
        id: String,
        workspace: String,
        project: String,
        after: u32,
    },
    Coding {
        target: String,
        change: String,
    },
    TaskPlan {
        target: String,
        version: String,
        change: String,
    },
    Solution {
        target: String,
        review: Option<(String, String)>,
    },
    Create {
        key: String,
        flow: Option<FlowTarget>,
        plan: Plan,
    },
    Get {
        id: String,
        after: u32,
    },
    List {
        before: u32,
    },
    Cancel {
        id: String,
        attempt: u32,
        key: String,
    },
    Retry {
        id: String,
        attempt: u32,
        key: String,
    },
    Claim {
        token: String,
    },
    Update {
        token: String,
        action: Action,
    },
}
#[derive(Serialize)]
pub enum Action {
    Renew,
    Report { seq: u32, phase: String },
    Release,
    Finish { outcome: Finish, clean: bool },
}
#[derive(Serialize)]
pub enum Finish {
    Artifact(String),
    Success(String),
    Failure { code: String, transient: bool },
    Cancelled,
}
#[derive(Serialize, Deserialize)]
struct Lease {
    digest: String,
    instance: String,
    until: u64,
    seq: u32,
}
#[derive(Serialize, Deserialize, Default)]
struct Step {
    lease: Option<Lease>,
    runs: u8,
    due: u64,
    result: Option<String>,
    failure: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct Job {
    id: String,
    plan: Plan,
    attempt: u32,
    status: Status,
    revision: u32,
    phase: String,
    steps: Vec<Step>,
    blocked: bool,
    deadline: u64,
}
pub struct Event {
    pub seq: u32,
    pub attempt: u32,
    pub phase: String,
    pub step: Option<usize>,
}
pub struct Snapshot {
    pub id: String,
    pub attempt: u32,
    pub terminal: bool,
    pub status: &'static str,
    pub revision: u32,
    pub phase: String,
    pub accepted: usize,
    pub total: usize,
    pub retryable: bool,
    pub events: Vec<Event>,
    pub result: Option<String>,
    pub error: Option<String>,
}
pub struct Grant {
    pub id: String,
    pub attempt: u32,
    pub step: usize,
    pub recipe: String,
    pub session: String,
    pub inputs: Vec<String>,
    pub reducing: bool,
    pub deadline: u64,
}
pub enum Reply {
    TraceCase {
        directory: String,
        environment: String,
        branch: String,
        head: String,
        destination: String,
        path: Option<String>,
        eligible: bool,
    },
    Delivery {
        data: String,
    },
    Overview {
        rows: Vec<OverviewRow>,
        next: u32,
    },
    Coding {
        job: Option<Snapshot>,
        data: Option<String>,
    },
    TaskPlan {
        job: Option<Snapshot>,
        candidate: Option<String>,
        approved: bool,
        record: Option<String>,
        revision: u32,
        confirmed: Option<i64>,
        history: Vec<u32>,
    },
    Solution {
        job: Option<Snapshot>,
        candidate: Option<String>,
        intent: Option<String>,
    },
    Snapshot(Snapshot),
    List(Vec<Snapshot>, u32),
    Claim(Option<Grant>),
    Ack {
        stop: bool,
    },
}

fn now_ms() -> Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Clock)?
        .as_millis()
        .try_into()
        .map_err(|_| Error::Clock)
}
fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn valid(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= MAX_IDENTIFIER_BYTES && !s.chars().any(char::is_control)
}
fn check(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(Error::Invalid) }
}
fn require(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(Error::Conflict) }
}
impl Job {
    fn retryable(&self) -> bool {
        !artifact_recipe(&self.plan.recipe)
            && matches!(self.status, Status::Failed | Status::Interrupted)
            && !self.blocked
            && self.attempt < MAX_ATTEMPTS
    }
    fn active(&self) -> bool {
        self.steps.iter().any(|s| s.lease.is_some())
    }
    fn transition(&mut self, to: Status) -> Result<()> {
        use Status::*;
        require(matches!(
            (self.status, to),
            (Queued, Running | Interrupted)
                | (Running, Cancelling | Succeeded | Failed | Interrupted)
                | (Cancelling, Interrupted)
                | (Failed | Interrupted, Queued)
        ))?;
        self.status = to;
        Ok(())
    }
    fn event(&mut self, tx: &Transaction, phase: &str, step: Option<usize>) -> Result<()> {
        self.revision = self.revision.checked_add(1).ok_or(Error::Conflict)?;
        self.phase = phase.to_owned();
        tx.execute(
            "INSERT INTO agent_events(job,seq,attempt,phase,step) VALUES(?,?,?,?,?)",
            params![
                self.id,
                self.revision,
                self.attempt,
                phase,
                step.map(u32::try_from)
                    .transpose()
                    .map_err(|_| Error::Invalid)?
            ],
        )?;
        tx.execute(
            "UPDATE agent_jobs SET state=?,body=? WHERE id=?",
            params![self.status.as_str(), serde_json::to_string(self)?, self.id],
        )?;
        Ok(())
    }
    fn snapshot(&self, tx: &Transaction, after: Option<u32>) -> Result<Snapshot> {
        let mut events = Vec::new();
        if let Some(cursor) = after {
            check(cursor <= self.revision)?;
            let mut query=tx.prepare("SELECT seq,attempt,phase,step FROM agent_events WHERE job=? AND seq>? ORDER BY seq LIMIT ?")?;
            for row in query.query_map(params![self.id, cursor, EVENT_PAGE_SIZE], |r| {
                Ok(Event {
                    seq: r.get(0)?,
                    attempt: r.get(1)?,
                    phase: r.get(2)?,
                    step: r.get::<_, Option<u16>>(3)?.map(usize::from),
                })
            })? {
                events.push(row?);
            }
        }
        let result = if after.is_some() && self.status == Status::Succeeded {
            self.steps.last().and_then(|s| s.result.clone())
        } else {
            None
        };
        Ok(Snapshot {
            id: self.id.clone(),
            attempt: self.attempt,
            status: self.status.as_str(),
            terminal: self.status.is_terminal(),
            revision: self.revision,
            phase: self.phase.clone(),
            accepted: self.steps.iter().filter(|s| s.result.is_some()).count(),
            total: self.steps.len(),
            retryable: self.retryable(),
            events,
            result,
            error: self.steps.iter().find_map(|s| s.failure.clone()),
        })
    }
    fn grant(&self, index: usize) -> Result<Grant> {
        let reducing = index == self.plan.inputs.len();
        let inputs = if reducing {
            self.steps
                .iter()
                .take(index)
                .map(|s| s.result.clone().ok_or(Error::Conflict))
                .collect::<Result<Vec<_>>>()?
        } else {
            vec![self.plan.inputs.get(index).ok_or(Error::Invalid)?.clone()]
        };
        Ok(Grant {
            id: self.id.clone(),
            attempt: self.attempt,
            step: index,
            recipe: self.plan.recipe.clone(),
            session: self.plan.session.clone(),
            inputs,
            reducing,
            deadline: self.deadline,
        })
    }
    fn next(&self, now: u64) -> Option<usize> {
        if !matches!(self.status, Status::Queued | Status::Running) || self.blocked {
            return None;
        }
        self.steps
            .iter()
            .enumerate()
            .find(|(i, s)| {
                s.lease.is_none()
                    && s.result.is_none()
                    && s.failure.is_none()
                    && s.due <= now
                    && (!matches!(
                        self.plan.recipe.as_str(),
                        coding::RECIPE | coding::review::RECIPE
                    ) || self.steps.iter().take(*i).all(|s| s.result.is_some()))
                    && (*i < self.plan.inputs.len()
                        || self.steps.iter().take(*i).all(|s| s.result.is_some()))
            })
            .map(|(i, _)| i)
    }
    fn expire(&mut self, tx: &Transaction, now: u64) -> Result<()> {
        if self.status.is_terminal() {
            return Ok(());
        }
        if self
            .steps
            .iter()
            .any(|s| s.lease.as_ref().is_some_and(|l| l.until <= now))
        {
            self.blocked = true;
            for s in &mut self.steps {
                s.lease = None;
            }
            self.transition(Status::Interrupted)?;
            self.event(tx, OWNER_LOST_PHASE, None)?;
        } else if now >= self.deadline && self.status != Status::Cancelling {
            self.transition(if self.active() {
                Status::Cancelling
            } else {
                Status::Interrupted
            })?;
            self.event(tx, DEADLINE_PHASE, None)?;
        }
        Ok(())
    }
    fn update(
        &mut self,
        tx: &Transaction,
        instance: &str,
        digest: &str,
        action: Action,
        now: u64,
    ) -> Result<Reply> {
        let (i, s) = self
            .steps
            .iter_mut()
            .enumerate()
            .find(|(_, s)| {
                s.lease
                    .as_ref()
                    .is_some_and(|l| l.instance == instance && l.digest == digest && l.until > now)
            })
            .ok_or(Error::Conflict)?;
        let stop = self.status == Status::Cancelling || self.blocked || now >= self.deadline;
        let lease = s.lease.as_mut().ok_or(Error::Conflict)?;
        match action {
            Action::Renew => {
                lease.until = now + LEASE_MS;
                tx.execute(
                    "UPDATE agent_jobs SET body=? WHERE id=?",
                    params![serde_json::to_string(self)?, self.id],
                )?;
            }
            Action::Report { seq, phase } => {
                check(REPORT_PHASES.contains(&phase.as_str()))?;
                if !stop && seq > lease.seq && seq <= MAX_PROGRESS_REPORTS {
                    lease.seq = seq;
                    self.event(tx, &phase, Some(i))?;
                }
            }
            Action::Release | Action::Finish { .. } => {
                let mut phase = RELEASED_PHASE;
                s.lease = None;
                if let Action::Finish { outcome, clean } = action {
                    if !clean {
                        self.blocked = true;
                        s.failure = Some(CLEANUP_UNKNOWN.into());
                        phase = CLEANUP_UNKNOWN_PHASE;
                    } else if !stop {
                        s.runs += 1;
                        match outcome {
                            Finish::Artifact(data) => {
                                let reference = match self.plan.recipe.as_str() {
                                    diagnosis::RECIPE => {
                                        match diagnosis::store(
                                            tx,
                                            &self.id,
                                            &data,
                                            &self.plan.inputs[i],
                                        ) {
                                            Ok(reference) => reference,
                                            Err(Error::Invalid | Error::Conflict) => {
                                                s.failure = Some("TRACE_SAVE_FAILED".into());
                                                self.transition(Status::Failed)?;
                                                self.event(tx, Status::Failed.as_str(), Some(i))?;
                                                return Ok(Reply::Ack { stop: true });
                                            }
                                            Err(error) => return Err(error),
                                        }
                                    }
                                    solutions::RECIPE => {
                                        solutions::store(tx, &self.id, &data, &self.plan.inputs)?
                                    }
                                    planning::RECIPE => {
                                        planning::store(tx, &self.id, &data, &self.plan.inputs)?
                                    }
                                    coding::RECIPE
                                    | coding::review::RECIPE
                                    | coding::review::REPAIR => {
                                        let reviewing = self.plan.recipe != coding::RECIPE;
                                        let accept = if reviewing {
                                            coding::review::store
                                        } else {
                                            coding::store
                                        };
                                        match accept(tx, &self.id, &data, &self.plan.inputs[i]) {
                                            Ok(reference) => reference,
                                            Err(Error::Invalid | Error::Conflict) => {
                                                s.failure = Some(
                                                    if reviewing {
                                                        "REVIEW_REJECTED"
                                                    } else {
                                                        "CODING_REJECTED"
                                                    }
                                                    .into(),
                                                );
                                                self.transition(Status::Failed)?;
                                                self.event(tx, Status::Failed.as_str(), Some(i))?;
                                                return Ok(Reply::Ack { stop: true });
                                            }
                                            Err(e) => return Err(e),
                                        }
                                    }
                                    _ => return Err(Error::Invalid),
                                };
                                s.result = Some(reference);
                                phase = ACCEPTED_PHASE;
                            }
                            Finish::Success(value) => {
                                require(!artifact_recipe(&self.plan.recipe))?;
                                check(
                                    !value.trim().is_empty()
                                        && serde_json::to_vec(&value)?.len() <= MAX_CANDIDATE_BYTES,
                                )?;
                                s.result = Some(value);
                                phase = ACCEPTED_PHASE;
                            }
                            Finish::Failure { code, transient } => {
                                check(
                                    valid(&code)
                                        && code
                                            .bytes()
                                            .all(|b| b.is_ascii_uppercase() || b == b'_'),
                                )?;
                                if transient && s.runs < self.plan.max_runs {
                                    s.due = now
                                        + RETRY_BASE_MS * (1u64 << s.runs)
                                        + u64::from(digest.bytes().next().unwrap_or_default());
                                    phase = RETRY_WAIT_PHASE;
                                } else {
                                    s.failure = Some(code);
                                    phase = STEP_FAILED_PHASE;
                                }
                            }
                            Finish::Cancelled => {
                                self.transition(Status::Cancelling)?;
                                phase = Status::Cancelling.as_str();
                            }
                        }
                    }
                }
                if stop && self.status == Status::Running {
                    self.transition(Status::Cancelling)?;
                }
                if !self.active() {
                    if stop || self.blocked || self.status == Status::Cancelling {
                        self.transition(Status::Interrupted)?;
                        phase = if self.blocked {
                            CLEANUP_UNKNOWN_PHASE
                        } else {
                            Status::Interrupted.as_str()
                        };
                    } else if self.steps.iter().all(|s| s.result.is_some()) {
                        self.transition(Status::Succeeded)?;
                        phase = Status::Succeeded.as_str();
                    } else if self.steps.iter().any(|s| s.failure.is_some())
                        && (matches!(
                            self.plan.recipe.as_str(),
                            coding::RECIPE | coding::review::RECIPE
                        ) || self
                            .steps
                            .iter()
                            .take(self.plan.inputs.len())
                            .all(|s| s.result.is_some() || s.failure.is_some()))
                    {
                        self.transition(Status::Failed)?;
                        phase = Status::Failed.as_str();
                    }
                }
                self.event(tx, phase, Some(i))?;
            }
        }
        Ok(Reply::Ack { stop })
    }
}

/// Single connection owned by the bounded Worker blocking lane.
pub struct Store {
    db: Connection,
    instance: String,
}
impl Store {
    /// Open or migrate the private profile database. Existing grants expire by lease.
    pub fn open(path: &Path, instance: String) -> Result<Self> {
        let db = Connection::open(path)?;
        db.busy_timeout(STORAGE_BUSY_TIMEOUT)?;
        db.execute_batch(include_str!("agents/schema.sql"))?;
        Ok(Self { db, instance })
    }
    /// Execute and commit one command. A disconnected requester must reconcile by key.
    pub fn execute(&mut self, scope: &str, cmd: Command) -> Result<Reply> {
        check(valid(scope))?;
        if let Command::Overview {
            id,
            workspace,
            project,
            after,
        } = cmd
        {
            return overview::read(&mut self.db, scope, &id, &workspace, &project, after);
        }
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_ms()?;
        let reply = match cmd {
            Command::TraceCase {
                id,
                workspace,
                project,
                directory,
                promote,
            } => diagnosis::case(&tx, scope, &id, &workspace, &project, directory, promote)?,
            Command::Delivery { location, change } => {
                delivery::operate(&tx, scope, location, &change, now)?
            }
            Command::Coding { target, change } => {
                coding::operate(&tx, scope, &self.instance, &target, &change, now)?
            }
            Command::Create { ref plan, .. }
                if matches!(
                    plan.recipe.as_str(),
                    coding::RECIPE | coding::review::RECIPE | coding::review::REPAIR
                ) =>
            {
                return Err(Error::Invalid);
            }
            _ => dispatch(&tx, scope, &self.instance, cmd, now)?,
        };
        tx.commit()?;
        Ok(reply)
    }
}
fn load(tx: &Transaction, scope: &str, id: &str) -> Result<Job> {
    let body: String = tx
        .query_row(
            "SELECT body FROM agent_jobs WHERE id=? AND scope=?",
            params![id, scope],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    Ok(serde_json::from_str(&body)?)
}
fn capacity(tx: &Transaction, scope: &str) -> Result<()> {
    let count: u32 = tx.query_row(
        "SELECT COUNT(*) FROM agent_jobs WHERE scope=? AND state IN (?,?,?)",
        params![
            scope,
            Status::Queued.as_str(),
            Status::Running.as_str(),
            Status::Cancelling.as_str()
        ],
        |r| r.get(0),
    )?;
    if count >= MAX_ACTIVE_PER_SCOPE {
        return Err(Error::Busy);
    }
    Ok(())
}
fn dispatch(
    tx: &Transaction,
    scope: &str,
    instance: &str,
    cmd: Command,
    now: u64,
) -> Result<Reply> {
    let mutation = match &cmd {
        Command::Create { key, plan, .. } => Some(("create", key, hash(serde_json::to_vec(plan)?))),
        Command::Cancel { id, attempt, key } => {
            Some(("cancel", key, hash(format!("{id}:{attempt}"))))
        }
        Command::Retry { id, attempt, key } => {
            Some(("retry", key, hash(format!("{id}:{attempt}"))))
        }
        _ => None,
    };
    if let Some((kind, key, fingerprint)) = &mutation {
        check(valid(key))?;
        let receipt = tx
            .query_row(
                "SELECT c.fingerprint,r.body FROM agent_commands c JOIN agent_receipts r
             ON r.job=c.job AND r.revision=c.revision
             WHERE c.scope=? AND c.kind=? AND c.key=?",
                params![scope, kind, key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        if let Some((previous, body)) = receipt {
            require(&previous == fingerprint)?;
            let original: Job = serde_json::from_str(&body)?;
            return Ok(Reply::Snapshot(original.snapshot(tx, None)?));
        }
    }
    let mutation = mutation.map(|(kind, key, f)| (kind, key.clone(), f));
    let job = match cmd {
        Command::TraceCase { .. }
        | Command::Coding { .. }
        | Command::Delivery { .. }
        | Command::Overview { .. } => {
            return Err(Error::Invalid);
        }
        Command::TaskPlan {
            target,
            version,
            change,
        } => return planning::operate(tx, scope, &target, &version, &change, now),
        Command::Solution { target, review } => {
            return solutions::latest(tx, scope, &target, review, now);
        }
        Command::Create { plan, flow, key } => {
            check(
                valid(&plan.recipe)
                    && valid(&plan.session)
                    && (1..=if plan.recipe == coding::RECIPE {
                        coding::MAX_STEPS
                    } else {
                        MAX_INPUTS
                    })
                        .contains(&plan.inputs.len())
                    && plan.inputs.iter().all(|i| valid(i))
                    && (plan.reduce
                        || plan.inputs.len() == 1
                        || matches!(
                            plan.recipe.as_str(),
                            coding::RECIPE | coding::review::RECIPE
                        ))
                    && (1..=MAX_RUNS_PER_STEP).contains(&plan.max_runs),
            )?;
            capacity(tx, scope)?;
            let id = tx.query_row("SELECT lower(hex(randomblob(?)))", [JOB_ID_BYTES], |r| {
                r.get(0)
            })?;
            let mut job = Job {
                id,
                steps: (0..plan.inputs.len() + usize::from(plan.reduce))
                    .map(|_| Step::default())
                    .collect(),
                plan,
                status: Status::Queued,
                attempt: 1,
                revision: 0,
                phase: String::new(),
                blocked: false,
                deadline: now + JOB_DEADLINE_MS,
            };
            tx.execute(
                "INSERT INTO agent_jobs(id,scope,state,body) VALUES(?,?,?,'')",
                params![job.id, scope, job.status.as_str()],
            )?;
            if matches!(
                job.plan.recipe.as_str(),
                solutions::RECIPE | planning::RECIPE
            ) {
                solutions::register(tx, scope, &job, now)?;
                overview::track(tx, scope, &job.plan, &key, flow.ok_or(Error::Invalid)?)?;
            } else {
                check(flow.is_none())?;
            }
            job.event(tx, job.status.as_str(), None)?;
            job
        }
        Command::Cancel { id, attempt, .. } => {
            let mut j = load(tx, scope, &id)?;
            j.expire(tx, now)?;
            require(j.attempt == attempt)?;
            if !j.status.is_terminal() && j.status != Status::Cancelling {
                let active = j.active();
                j.transition(if active {
                    Status::Cancelling
                } else {
                    Status::Interrupted
                })?;
                j.event(tx, j.status.as_str(), None)?;
            }
            j
        }
        Command::Retry { id, attempt, .. } => {
            let mut j = load(tx, scope, &id)?;
            require(j.attempt == attempt && j.retryable())?;
            capacity(tx, scope)?;
            j.attempt += 1;
            j.deadline = now + JOB_DEADLINE_MS;
            for s in &mut j.steps {
                if s.result.is_none() {
                    *s = Step::default();
                }
            }
            j.transition(Status::Queued)?;
            j.event(tx, j.status.as_str(), None)?;
            j
        }
        Command::Get { id, after } => {
            let mut j = load(tx, scope, &id)?;
            j.expire(tx, now)?;
            return Ok(Reply::Snapshot(j.snapshot(tx, Some(after))?));
        }
        Command::List { before } => {
            let mut stmt=tx.prepare("SELECT ordinal,body FROM agent_jobs WHERE scope=? AND (?=0 OR ordinal<?) ORDER BY ordinal DESC LIMIT ?")?;
            let mut items = Vec::new();
            let mut cursor = 0;
            for row in stmt.query_map(params![scope, before, before, JOB_PAGE_SIZE], |r| {
                Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?))
            })? {
                let (ordinal, body) = row?;
                let mut j: Job = serde_json::from_str(&body)?;
                j.expire(tx, now)?;
                items.push(j.snapshot(tx, None)?);
                cursor = ordinal;
            }
            return Ok(Reply::List(items, cursor));
        }
        Command::Claim { token } => {
            check(token.len() == TOKEN_HEX_LENGTH && token.bytes().all(|v| v.is_ascii_hexdigit()))?;
            let digest = hash(token);
            if let Some(id) = tx
                .query_row(
                    "SELECT job FROM agent_runs WHERE digest=?",
                    [&digest],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
            {
                let j = load(tx, scope, &id)?;
                let index = j
                    .steps
                    .iter()
                    .position(|s| {
                        s.lease.as_ref().is_some_and(|l| {
                            l.instance == instance && l.digest == digest && l.until > now
                        })
                    })
                    .ok_or(Error::Conflict)?;
                require(j.status == Status::Running && !j.blocked && now < j.deadline)?;
                return Ok(Reply::Claim(Some(j.grant(index)?)));
            }
            let mut stmt=tx.prepare("SELECT id FROM agent_jobs WHERE scope=? AND state IN (?,?,?) ORDER BY ordinal LIMIT ?")?;
            let ids = stmt
                .query_map(
                    params![
                        scope,
                        Status::Queued.as_str(),
                        Status::Running.as_str(),
                        Status::Cancelling.as_str(),
                        MAX_ACTIVE_PER_SCOPE
                    ],
                    |r| r.get::<_, String>(0),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for id in ids {
                let mut j = load(tx, scope, &id)?;
                j.expire(tx, now)?;
                if let Some(index) = j.next(now) {
                    // Never interrupt an in-flight edit. Once its checkpoint commits, the
                    // next lease is withheld and continuation needs a new scoped ticket.
                    if j.plan.recipe == coding::RECIPE
                        && !j.active()
                        && delivery::batch_paused(tx, scope, &id)?
                    {
                        j.transition(Status::Interrupted)?;
                        j.event(tx, Status::Interrupted.as_str(), None)?;
                        continue;
                    }
                    let grant = j.grant(index)?;
                    tx.execute(
                        "INSERT INTO agent_runs(digest,job,attempt,step) VALUES(?,?,?,?)",
                        params![
                            digest,
                            j.id,
                            j.attempt,
                            u32::try_from(index).map_err(|_| Error::Invalid)?
                        ],
                    )?;
                    j.steps.get_mut(index).ok_or(Error::Conflict)?.lease = Some(Lease {
                        digest,
                        instance: instance.to_owned(),
                        until: now + LEASE_MS,
                        seq: 0,
                    });
                    if j.status == Status::Queued {
                        j.transition(Status::Running)?;
                    }
                    j.event(tx, CLAIMED_PHASE, Some(index))?;
                    return Ok(Reply::Claim(Some(grant)));
                }
            }
            return Ok(Reply::Claim(None));
        }
        Command::Update { token, action } => {
            let digest = hash(token);
            let (id, existing) = tx
                .query_row(
                    "SELECT job,receipt FROM agent_runs WHERE digest=?",
                    [&digest],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                )
                .optional()?
                .ok_or(Error::Conflict)?;
            let mut j = load(tx, scope, &id)?;
            let fingerprint = hash(serde_json::to_vec(&action)?);
            if let Some(value) = existing {
                require(value == fingerprint)?;
                return Ok(Reply::Ack { stop: true });
            }
            let finalizing = matches!(action, Action::Finish { .. } | Action::Release);
            let reply = j.update(tx, instance, &digest, action, now)?;
            if finalizing {
                tx.execute(
                    "UPDATE agent_runs SET receipt=? WHERE digest=?",
                    params![fingerprint, digest],
                )?;
            }
            return Ok(reply);
        }
    };
    if let Some((kind, key, fingerprint)) = mutation {
        tx.execute(
            "INSERT INTO agent_commands(scope,kind,key,fingerprint,job,revision) VALUES(?,?,?,?,?,?)",
            params![scope,kind,key,fingerprint,job.id,job.revision],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO agent_receipts(job,revision,body) VALUES(?,?,?)",
            params![job.id, job.revision, serde_json::to_string(&job)?],
        )?;
    }
    Ok(Reply::Snapshot(job.snapshot(tx, None)?))
}

pub struct OverviewRow {
    pub job: Option<String>,
    pub directory: String,
    pub path: String,
    pub stage: &'static str,
    pub reason: &'static str,
    pub done: u32,
    pub total: u32,
    pub updated: i64,
    pub version: u32,
}
