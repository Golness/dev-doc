//! Versioned, owner-only discussion. Agent reports never grant approval or publication.
use super::{
    BUDGET, Command, Error, File, Job, PATCH_LIMIT, Plan, Reply, Result, Run, Status, apply, check,
    dispatch, hash, latest, load, order, require, solutions,
};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub(in crate::jobs::agents) const RECIPE: &str = "review.v1";
pub(in crate::jobs::agents) const REPAIR: &str = "repair.v1";
const ROUNDS: u32 = 5;
const MAX_VERSIONS: u32 = 128;
mod coverage;
use coverage::{Exception, Round, Subject};
const MAX_PAGE: usize = BUDGET + 96 * 1024;
const MAX_NOTES: usize = 64;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Anchor {
    task: String,
    path: String,
    side: String,
    line: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Finding {
    anchor: Anchor,
    level: String,
    message: String,
}
#[derive(Serialize, Deserialize)]
struct Decision {
    action: String,
    text: String,
    version: u32,
}
#[derive(Serialize, Deserialize)]
struct Thread {
    finding: Finding,
    manual: bool,
    origin: u32,
    events: Vec<Decision>,
}
fn open_issues(page: &Page) -> bool {
    page.threads
        .iter()
        .any(|t| t.open() && t.finding.level != "suggestion")
}
pub(in crate::jobs::agents) fn has_blocker(body: &str) -> Result<bool> {
    let page: Page = serde_json::from_str(body)?;
    Ok(open_issues(&page) || !coverage::outcome(&page).blocked.is_empty())
}

pub(in crate::jobs::agents) fn summary(
    tx: &Transaction,
    id: &str,
    partial: bool,
    rules: &str,
) -> Result<serde_json::Value> {
    let raw: Option<String> = tx
        .query_row(
            "SELECT body FROM review_pages WHERE run=? ORDER BY version DESC LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    let page = raw
        .as_deref()
        .map(serde_json::from_str::<Page>)
        .transpose()?;
    let rounds = page
        .as_ref()
        .and_then(|p| p.report.as_ref())
        .map_or(0, |r| r.reviews.len());
    let coverage = page.as_ref().map(coverage::outcome);
    let ready = !partial
        && rounds == ROUNDS as usize
        && coverage.as_ref().is_some_and(|c| c.blocked.is_empty())
        && !page.as_ref().is_some_and(open_issues);
    Ok(
        serde_json::json!({"partial":partial,"rulesRevision":rules,"rounds":rounds,"coverage":coverage,"ready":ready}),
    )
}

impl Thread {
    fn open(&self) -> bool {
        !self
            .events
            .iter()
            .any(|e| matches!(e.action.as_str(), "dismiss" | "defer" | "resolve" | "fixed"))
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Evidence {
    anchor: Anchor,
    detail: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Followup {
    issue: u32,
    fixed: bool,
    detail: String,
}
#[derive(Serialize, Deserialize)]
struct Report {
    reviews: Vec<Round>,
    summary: String,
    checks: Vec<Evidence>,
    codes: Vec<String>,
    tokens: Option<u32>,
    backend: String,
}
#[derive(Serialize, Deserialize)]
struct Page {
    groups: Vec<Subject>,
    files: Vec<File>,
    threads: Vec<Thread>,
    report: Option<Report>,
    repair: Option<Repair>,
}
#[derive(Serialize, Deserialize)]
struct Repair {
    issue: u32,
    summary: String,
    backend: String,
    tokens: Option<u32>,
    codes: Vec<String>,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Request {
    View {
        run: String,
        version: u32,
    },
    Note {
        run: String,
        stamp: String,
        finding: Finding,
    },
    Decide {
        run: String,
        stamp: String,
        issue: u32,
        decision: String,
        text: String,
    },
    Launch {
        run: String,
        stamp: String,
        issue: u32,
        policy: String,
        backend: String,
        key: String,
        session: String,
    },
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Output {
    Report {
        role: u32,
        covered: Vec<usize>,
        exceptions: Vec<Exception>,
        summary: String,
        checks: Vec<Evidence>,
        findings: Vec<Finding>,
        followup: Vec<Followup>,
        codes: Vec<String>,
        tokens: Option<u32>,
    },
    Repair {
        groups: Vec<super::Group>,
        sources: Vec<super::Source>,
        summary: String,
        files: Vec<File>,
        codes: Vec<String>,
        tokens: Option<u32>,
    },
}

fn valid_text(text: &str) -> bool {
    !text.trim().is_empty() && text.len() <= 2048 && !text.contains('\0')
}
fn anchor(run: &Run, files: &[File], a: &Anchor) -> Result<()> {
    let f = files
        .iter()
        .find(|f| f.path == a.path)
        .ok_or(Error::Invalid)?;
    let body = match a.side.as_str() {
        "before" => f.before.as_deref().ok_or(Error::Invalid)?,
        "after" => &f.after,
        _ => return Err(Error::Invalid),
    };
    check(
        run.order.contains(&a.task)
            && a.line > 0
            && body.lines().nth((a.line - 1) as usize).is_some(),
    )
}
fn validate(run: &Run, files: &[File], f: &Finding) -> Result<()> {
    anchor(run, files, &f.anchor)?;
    check(valid_text(&f.message) && matches!(f.level.as_str(), "block" | "question" | "suggestion"))
}

struct Session {
    id: String,
    run: Run,
    version: u32,
    last: u32,
    rounds: u32,
    page: Page,
}
impl Session {
    fn load(
        tx: &Transaction,
        scope: &str,
        target: &str,
        id: &str,
        version: u32,
        now: u64,
    ) -> Result<Self> {
        let (job, body) = latest(tx, scope, target, now)?.ok_or(Error::Conflict)?;
        require(job.id == id && job.status == Status::Succeeded)?;
        let mut run: Run = serde_json::from_str(&body)?;
        require(!run.files.is_empty() && run.steps.len() == run.order.len())?;
        let last: u32 = tx.query_row(
            "SELECT COALESCE(MAX(version),1) FROM review_pages WHERE run=?",
            [id],
            |r| r.get(0),
        )?;
        let version = if version == 0 { last } else { version };
        require(version <= last)?;
        let raw: Option<String> = tx
            .query_row(
                "SELECT body FROM review_pages WHERE run=? AND version=?",
                params![id, version],
                |r| r.get(0),
            )
            .optional()?;
        let page = match raw {
            Some(s) => serde_json::from_str(&s)?,
            None if version == 1 => Page {
                groups: run
                    .steps
                    .iter()
                    .flat_map(|s| {
                        s.groups.iter().map(|g| Subject {
                            task: s.task.clone(),
                            proof: g.clone(),
                        })
                    })
                    .collect(),
                files: std::mem::take(&mut run.files),
                threads: vec![],
                report: None,
                repair: None,
            },
            None => return Err(Error::Conflict),
        };
        let rounds = page.report.as_ref().map_or(0, |r| r.reviews.len() as u32);
        Ok(Self {
            id: job.id,
            run,
            version,
            last,
            rounds,
            page,
        })
    }
    fn stamp(&self) -> Result<String> {
        Ok(hash(serde_json::to_vec(&(
            &self.id,
            self.version,
            &self.page,
        ))?))
    }
    fn write(&self, tx: &Transaction) -> Result<()> {
        let text = serde_json::to_string(&self.page)?;
        check(text.len() <= MAX_PAGE && self.page.threads.len() <= MAX_NOTES)?;
        tx.execute(
            "INSERT INTO review_pages(run,version,body) VALUES(?,?,?)
           ON CONFLICT(run,version) DO UPDATE SET body=excluded.body",
            params![self.id, self.version, text],
        )?;
        Ok(())
    }
    fn issue(&mut self, n: u32) -> Result<&mut Thread> {
        let i = n.checked_sub(1).ok_or(Error::Invalid)?;
        self.page.threads.get_mut(i as usize).ok_or(Error::Invalid)
    }
    fn view(self, tx: &Transaction, scope: &str, now: u64) -> Result<Reply> {
        let current = activity(tx, scope, &self.id, Some(self.version), now)?;
        let issue = current.as_ref().map(|(_, i)| *i);
        let job = current.map(|(j, _)| j.snapshot(tx, None)).transpose()?;
        let data =
            serde_json::json!({"version":self.version,"latest":self.last,"stamp":self.stamp()?,
            "rounds":self.rounds,"coverage":coverage::outcome(&self.page),"issue":issue,"page":self.page})
            .to_string();
        Ok(Reply::Coding {
            job,
            data: Some(data),
        })
    }
}
fn activity(
    tx: &Transaction,
    scope: &str,
    id: &str,
    version: Option<u32>,
    now: u64,
) -> Result<Option<(Job, u32)>> {
    let item:Option<(String,u32)>=tx.query_row(
        "SELECT a.job,a.issue FROM review_jobs a JOIN agent_jobs j ON a.job=j.id
         WHERE a.run=? AND j.scope=? AND (? IS NULL OR a.version=?) ORDER BY j.ordinal DESC LIMIT 1",
        params![id,scope,version,version],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    let Some((key, issue)) = item else {
        return Ok(None);
    };
    let mut job = load(tx, scope, &key)?;
    job.expire(tx, now)?;
    Ok(Some((job, issue)))
}
pub(super) fn idle(tx: &Transaction, scope: &str, id: &str, now: u64) -> Result<()> {
    if let Some((job, _)) = activity(tx, scope, id, None, now)? {
        require(job.status.is_terminal() && !job.blocked)?;
    }
    Ok(())
}
pub(super) fn operate(
    tx: &Transaction,
    scope: &str,
    instance: &str,
    target: &str,
    request: Request,
    now: u64,
) -> Result<Reply> {
    let (id, stamp) = match &request {
        Request::View { run, version } => {
            return Session::load(tx, scope, target, run, *version, now)?.view(tx, scope, now);
        }
        Request::Note { run, stamp, .. }
        | Request::Decide { run, stamp, .. }
        | Request::Launch { run, stamp, .. } => (run, stamp),
    };
    let mut s = Session::load(tx, scope, target, id, 0, now)?;
    require(&s.stamp()? == stamp && order(tx, scope, target, &s.run.spec, now)? == s.run.order)?;
    idle(tx, scope, id, now)?;
    let version = s.version;
    match request {
        Request::Note { finding, .. } => {
            validate(&s.run, &s.page.files, &finding)?;
            s.page.threads.push(Thread {
                finding,
                manual: true,
                origin: version,
                events: vec![],
            });
        }
        Request::Decide {
            issue,
            decision,
            text,
            ..
        } => {
            let thread = s.issue(issue)?;
            require(thread.open())?;
            check(
                valid_text(&text)
                    && match decision.as_str() {
                        "reply" => true,
                        "dismiss" => !thread.manual,
                        "resolve" => thread.manual,
                        "defer" => thread.finding.level == "suggestion",
                        _ => false,
                    },
            )?;
            thread.events.push(Decision {
                action: decision,
                text,
                version,
            });
        }
        Request::Launch {
            issue,
            backend,
            policy,
            key,
            session,
            stamp,
            ..
        } => {
            check(super::super::valid(&backend) && solutions::digest(&policy))?;
            if key.starts_with("flow:") {
                super::super::delivery::admit(tx, scope, target, &key)?;
            }

            let recipe = if issue == 0 {
                require(s.rounds < ROUNDS)?;
                if s.rounds > 0 {
                    let prior:String=tx.query_row("SELECT r.policy FROM review_jobs r JOIN agent_jobs j ON j.id=r.job WHERE r.run=? AND r.version=? AND r.issue=0 ORDER BY j.ordinal DESC LIMIT 1",params![s.id,version],|r|r.get(0))?;
                    require(prior == policy)?;
                }
                RECIPE
            } else {
                require(
                    s.page.report.is_some() && version < MAX_VERSIONS && s.issue(issue)?.open(),
                )?;
                super::check_writer(tx, scope, now)?;
                REPAIR
            };
            let reference = hash(format!("{policy}:{key}"));
            let plan = Plan {
                recipe: recipe.into(),
                session,
                inputs: if issue == 0 {
                    (s.rounds + 1..=ROUNDS)
                        .map(|role| format!("{reference}.{role}"))
                        .collect()
                } else {
                    vec![reference.clone()]
                },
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
            s.write(tx)?;
            tx.execute("INSERT INTO review_jobs(job,run,version,issue,reference,backend,policy,stamp) VALUES(?,?,?,?,?,?,?,?)",
            params![job.id,s.id,version,issue,reference,backend,policy,stamp])?;
            return Ok(reply);
        }
        Request::View { .. } => return Err(Error::Invalid),
    }
    s.write(tx)?;
    s.view(tx, scope, now)
}

struct Binding {
    scope: String,
    target: String,
    run: String,
    issue: u32,
    backend: String,
    stamp: String,
}
pub(in crate::jobs::agents) fn store(
    tx: &Transaction,
    id: &str,
    data: &str,
    reference: &str,
) -> Result<String> {
    check(data.len() <= PATCH_LIMIT)?;
    let (key, step) = reference.split_once('.').unwrap_or((reference, ""));
    let b=tx.query_row(
        "SELECT j.scope,c.target,a.run,a.issue,a.backend,a.stamp FROM review_jobs a
         JOIN coding_runs c ON c.job=a.run JOIN agent_jobs j ON j.id=a.job WHERE a.job=? AND a.reference=?",
        params![id,key],|row|Ok(Binding{scope:row.get(0)?,target:row.get(1)?,run:row.get(2)?,issue:row.get(3)?,backend:row.get(4)?,stamp:row.get(5)?}))?;
    let now = super::super::now_ms()?;
    let mut s = Session::load(tx, &b.scope, &b.target, &b.run, 0, now)?;
    require(
        s.stamp()? == b.stamp && order(tx, &b.scope, &b.target, &s.run.spec, now)? == s.run.order,
    )?;
    let outcome: Output = serde_json::from_str(data).map_err(|_| Error::Invalid)?;
    let (summary, codes) = match &outcome {
        Output::Report { summary, codes, .. } | Output::Repair { summary, codes, .. } => {
            (summary, codes)
        }
    };
    check(
        valid_text(summary) && codes.len() <= 4096 && codes.iter().all(|v| super::super::valid(v)),
    )?;
    match outcome {
        Output::Report {
            role,
            covered,
            exceptions,
            summary,
            checks,
            findings,
            followup,
            codes,
            tokens,
        } => {
            require(
                b.issue == 0 && role == s.rounds + 1 && role <= ROUNDS && step == role.to_string(),
            )?;
            let mut round = Round {
                role,
                read: vec![],
                summary: summary.clone(),
                covered,
                exceptions,
            };
            coverage::validate(&s.page, &round, &codes)?;
            check(role == 2 || (checks.is_empty() && followup.is_empty()))?;
            let mut tasks = HashSet::new();
            for proof in &checks {
                anchor(&s.run, &s.page.files, &proof.anchor)?;
                check(valid_text(&proof.detail) && tasks.insert(&proof.anchor.task))?;
            }
            check(role != 2 || tasks.len() == s.run.order.len())?;
            let mut pending = HashSet::new();
            for (i, t) in s.page.threads.iter().enumerate() {
                if role == 2 && t.open() && t.origin < s.version {
                    pending.insert(i + 1);
                }
            }
            for f in followup {
                check(pending.remove(&(f.issue as usize)) && valid_text(&f.detail))?;
                let version = s.version;
                let issue = s.issue(f.issue)?;
                let action = if f.fixed && !issue.manual {
                    "fixed"
                } else {
                    "recheck"
                };
                issue.events.push(Decision {
                    version,
                    action: action.into(),
                    text: f.detail,
                });
            }
            check(pending.is_empty())?;
            for finding in findings {
                validate(&s.run, &s.page.files, &finding)?;
                s.page.threads.push(Thread {
                    finding,
                    manual: false,
                    origin: s.version,
                    events: vec![],
                });
            }
            let report = s.page.report.get_or_insert_with(|| Report {
                reviews: vec![],
                summary: String::new(),
                checks: vec![],
                codes: vec![],
                tokens: Some(0),
                backend: b.backend.clone(),
            });
            require(report.backend == b.backend)?;
            report.summary = summary;
            // Stable positions refer to this report's read receipts only, never to the active file.
            let mut index: std::collections::HashMap<_, _> = report
                .codes
                .iter()
                .cloned()
                .enumerate()
                .map(|(i, c)| (c, i))
                .collect();
            for code in codes {
                let slot = *index.entry(code.clone()).or_insert_with(|| {
                    report.codes.push(code);
                    report.codes.len() - 1
                });
                round.read.push(slot);
            }
            report.reviews.push(round);
            if role == 2 {
                report.checks = checks;
            }

            check(report.codes.len() <= 4096)?;
            report.tokens = report
                .tokens
                .zip(tokens)
                .and_then(|(a, b)| a.checked_add(b));
            if role == ROUNDS {
                coverage::record_issues(&mut s.page, s.version)?;
            }
        }
        Output::Repair {
            groups,
            sources,
            summary,
            files,
            codes,
            tokens,
        } => {
            require(
                b.issue > 0
                    && s.page.report.is_some()
                    && s.version < MAX_VERSIONS
                    && s.issue(b.issue)?.open(),
            )?;
            let task = s.issue(b.issue)?.finding.anchor.task.clone();
            let ids = super::validate_groups(&groups, &codes, &files, &sources)?;
            check(
                s.page
                    .groups
                    .iter()
                    .filter(|g| g.task == task)
                    .flat_map(|g| &g.proof.codes)
                    .all(|id| ids.contains(id.as_str())),
            )?;
            // Rewriting a group cannot turn an outstanding required test into static proof.
            let tests: HashSet<_> = groups
                .iter()
                .filter(|g| g.kind == "test")
                .flat_map(|g| &g.codes)
                .collect();
            check(
                s.page
                    .groups
                    .iter()
                    .filter(|g| g.task == task && g.proof.kind == "test")
                    .flat_map(|g| &g.proof.codes)
                    .all(|id| tests.contains(id)),
            )?;
            s.page.groups.retain(|g| g.task != task);
            s.page
                .groups
                .extend(groups.into_iter().map(|proof| Subject {
                    task: task.clone(),
                    proof,
                }));
            s.run.files = std::mem::take(&mut s.page.files);
            apply(&mut s.run, &summary, &codes, files)?;
            check(serde_json::to_vec(&s.run)?.len() <= BUDGET)?;
            s.page.files = std::mem::take(&mut s.run.files);
            s.page.repair = Some(Repair {
                summary,
                codes,
                tokens,
                backend: b.backend,
                issue: b.issue,
            });
            s.page.report = None;
            s.version += 1;
        }
    }
    s.write(tx)?;
    // The next leased role must start from exactly the page this receipt committed.
    tx.execute(
        "UPDATE review_jobs SET stamp=? WHERE job=?",
        params![s.stamp()?, id],
    )?;
    Ok(hash(data))
}

pub(in crate::jobs::agents) struct Reviewed {
    pub tasks: usize,
    pub version: String,
    pub stamp: String,
    pub paths: Vec<String>,
    pub manifest: String,
    pub files: Vec<(String, String)>,
}
pub(in crate::jobs::agents) fn publication(
    tx: &Transaction,
    scope: &str,
    target: &str,
    id: &str,
    version: u32,
    now: u64,
) -> Result<Reviewed> {
    idle(tx, scope, id, now)?;
    let s = Session::load(tx, scope, target, id, version, now)?;
    require(
        s.version == version
            && s.last == version
            && s.rounds == ROUNDS
            && coverage::outcome(&s.page).blocked.is_empty()
            && !open_issues(&s.page)
            && !s.page.files.is_empty()
            && order(tx, scope, target, &s.run.spec, now)? == s.run.order,
    )?;
    let stamp = s.stamp()?;
    let spec = s.run.spec;
    Ok(Reviewed {
        tasks: s.run.order.len(),
        stamp,
        version: spec.version,
        paths: spec.files.keys().cloned().collect(),
        manifest: serde_json::to_string(&spec.files)?,
        files: s
            .page
            .files
            .into_iter()
            .map(|f| (f.path, f.after))
            .collect(),
    })
}
