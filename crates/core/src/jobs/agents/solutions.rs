//! Only a live, cleaned execution can atomically attach a candidate to a successful job.
use super::{Error, Job, Reply, Result, Status, check, hash, load, require};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::Deserialize;
pub(super) const RECIPE: &str = "solution.v1";
const RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;
pub(super) fn digest(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn recent(tx: &Transaction, scope: &str, target: &str) -> Result<Option<String>> {
    Ok(tx.query_row("SELECT j.id FROM solution_runs s JOIN agent_jobs j ON j.id=s.job WHERE j.scope=? AND s.target=? ORDER BY j.ordinal DESC LIMIT 1",params![scope,target],|row|row.get(0)).optional()?)
}

pub(super) fn register(tx: &Transaction, scope: &str, job: &Job, now: u64) -> Result<()> {
    let reference = job.plan.inputs.first().ok_or(Error::Invalid)?;
    let (target, permission) = reference.split_once('.').ok_or(Error::Invalid)?;
    check(
        digest(target)
            && digest(permission)
            && job.plan.max_runs == 1
            && !job.plan.reduce
            && job.plan.inputs.len() == 1,
    )?;
    if let Some(id) = recent(tx, scope, target)? {
        let mut previous = load(tx, scope, &id)?;
        previous.expire(tx, now)?;
        let pending: bool = tx.query_row(
            "SELECT intent IS NOT NULL AND reviewed=0 FROM solution_runs WHERE job=?",
            [&id],
            |r| r.get(0),
        )?;
        require(previous.status.is_terminal() && !pending)?;
        if job.plan.recipe == super::planning::RECIPE {
            let unresolved: bool = tx.query_row(
                "SELECT candidate IS NOT NULL AND expires>=? FROM solution_runs WHERE job=?",
                params![i64::try_from(now).map_err(|_| Error::Clock)?, id],
                |row| row.get(0),
            )?;
            require(!unresolved)?;
        }
    }
    tx.execute("UPDATE solution_runs SET candidate=NULL WHERE expires<? AND intent IS NULL AND candidate IS NOT NULL",[i64::try_from(now).map_err(|_|Error::Clock)?])?;
    tx.execute(
        "INSERT INTO solution_runs(job,target,expires) VALUES(?,?,?)",
        params![
            job.id,
            target,
            i64::try_from(now + RETENTION_MS).map_err(|_| Error::Clock)?
        ],
    )?;
    Ok(())
}
#[derive(Deserialize)]
struct Artifact {
    reference: String,
    version: String,
    head: String,
    sections: Vec<Section>,
    evidence: Vec<Evidence>,
}
#[derive(Deserialize)]
struct Evidence {
    path: String,
    start: u32,
    end: u32,
    digest: Option<String>,
}
#[derive(Deserialize)]
struct Section {
    title: String,
    body: String,
    lines: Vec<u32>,
    sources: Vec<usize>,
}
pub(super) fn store(tx: &Transaction, id: &str, data: &str, inputs: &[String]) -> Result<String> {
    check(!data.is_empty() && data.len() <= 192 * 1024)?;
    let record: Artifact = serde_json::from_str(data).map_err(|_| Error::Invalid)?;
    require(inputs.first() == Some(&record.reference))?;
    check(
        digest(&record.version)
            && matches!(record.head.len(), 40 | 64)
            && record.head.bytes().all(|c| c.is_ascii_hexdigit())
            && !record.evidence.is_empty()
            && record.evidence.iter().all(|e| {
                e.start > 0
                    && e.end >= e.start
                    && crate::solution::eligible(&e.path)
                    && e.digest.as_deref().is_none_or(digest)
            })
            && !record.sections.is_empty()
            && record.sections.iter().all(|s| {
                !s.title.trim().is_empty()
                    && !s.body.trim().is_empty()
                    && !s.lines.is_empty()
                    && s.lines.iter().all(|l| *l > 0)
                    && !s.sources.is_empty()
                    && s.sources
                        .iter()
                        .all(|n| *n > 0 && *n <= record.evidence.len())
            }),
    )?;
    require(
        tx.execute(
            "UPDATE solution_runs SET candidate=? WHERE job=? AND candidate IS NULL",
            params![data, id],
        )? == 1,
    )?;
    Ok(hash(data))
}

/// The publication intent is the hash of the exact reviewed text, never a write grant.
pub(super) fn latest(
    tx: &Transaction,
    scope: &str,
    target: &str,
    review: Option<(String, String)>,
    now: u64,
) -> Result<Reply> {
    check(digest(target))?;
    let Some(id) = recent(tx, scope, target)? else {
        require(review.is_none())?;
        return Ok(Reply::Solution {
            job: None,
            candidate: None,
            intent: None,
        });
    };
    let mut job = load(tx, scope, &id)?;
    job.expire(tx, now)?;
    let (mut data, mut intent, done, expires): (Option<String>, Option<String>, bool, i64) = tx
        .query_row(
            "SELECT candidate,intent,reviewed,expires FROM solution_runs WHERE job=?",
            [&id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
    if expires < i64::try_from(now).map_err(|_| Error::Clock)? && intent.is_none() {
        data = None;
    }
    if let Some((expected, decision)) = review {
        require(expected == id && job.status == Status::Succeeded)?;
        // A refresh may have observed the saved document and finalized this same intent first.
        if done && decision == "published" && intent.is_some() && data.is_none() {
            return Ok(Reply::Solution {
                job: Some(job.snapshot(tx, None)?),
                candidate: None,
                intent,
            });
        }
        require(!done && data.is_some())?;
        match decision.as_str() {
            "discard" | "published" => {
                require(decision == "discard" || intent.is_some())?;
                if decision == "discard" {
                    intent = None;
                }
                tx.execute(
                    "UPDATE solution_runs SET reviewed=1,candidate=NULL,intent=? WHERE job=?",
                    params![intent, id],
                )?;
                data = None;
            }
            _ => {
                check(digest(&decision))?;
                require(intent.is_none() || intent.as_ref() == Some(&decision))?;
                tx.execute(
                    "UPDATE solution_runs SET intent=? WHERE job=?",
                    params![decision, id],
                )?;
                intent = Some(decision);
            }
        }
    }
    if let Some(value) = &data {
        require(
            job.status == Status::Succeeded
                && job.steps.last().and_then(|s| s.result.as_ref()) == Some(&hash(value)),
        )?;
    }
    Ok(Reply::Solution {
        job: Some(job.snapshot(tx, None)?),
        candidate: data,
        intent,
    })
}
