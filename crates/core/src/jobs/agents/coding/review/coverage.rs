//! A proof can cover many codes. Exceptions never disappear behind another proof.
use super::super::Group;
use super::{Anchor, Finding, Page, Result, Thread, check, valid_text};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};

#[derive(Deserialize, Serialize)]
pub(super) struct Subject {
    pub task: String,
    pub proof: Group,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Exception {
    group: usize,
    code: String,
    verdict: String,
    detail: String,
}
#[derive(Deserialize, Serialize)]
pub(super) struct Round {
    pub role: u32,
    pub read: Vec<usize>,
    pub summary: String,
    pub covered: Vec<usize>,
    pub exceptions: Vec<Exception>,
}

pub(super) fn validate(page: &Page, r: &Round, codes: &[String]) -> Result<()> {
    let read: HashSet<_> = codes.iter().collect();
    let covered: HashSet<_> = r.covered.iter().copied().collect();
    check(
        covered.len() == r.covered.len()
            && covered.iter().all(|&n| n > 0 && n <= page.groups.len()),
    )?;
    let mut seen = HashSet::new();
    for e in &r.exceptions {
        check(
            covered.contains(&e.group)
                && read.contains(&e.code)
                && valid_text(&e.detail)
                && page.groups[e.group - 1].proof.codes.contains(&e.code)
                && matches!(
                    e.verdict.as_str(),
                    "outside" | "violation" | "missing" | "triggered"
                )
                && seen.insert((e.group, &e.code)),
        )?;
    }
    for (i, g) in page.groups.iter().enumerate() {
        let n = i + 1;
        let challenged = page.report.as_ref().is_some_and(|p| {
            p.reviews
                .iter()
                .any(|role| role.exceptions.iter().any(|e| e.group == n))
        });
        if matches!(r.role, 1 | 2 | 3 | 5)
            || (r.role == 4 && (g.proof.kind != "applied" || challenged))
        {
            check(covered.contains(&n))?;
        }
        if matches!(r.role, 1 | 2) || (r.role == 4 && covered.contains(&n)) {
            check(g.proof.codes.iter().all(|c| read.contains(c)))?;
        }
        if r.role == 2 && g.proof.kind != "existing" {
            let file = page.files.iter().find(|f| f.path == g.proof.path);
            check(file.is_some_and(|f| {
                g.proof.line > 0
                    && f.after
                        .lines()
                        .nth(g.proof.line - 1)
                        .is_some_and(|s| !s.trim().is_empty())
            }))?;
        }
    }
    Ok(())
}

#[derive(Serialize)]
pub(super) struct Outcome {
    total: usize,
    pub blocked: BTreeSet<String>,
    excluded: BTreeSet<String>,
}

fn disposition(page: &Page, n: usize, code: &str) -> (&'static str, Option<String>) {
    let proof = &page.groups[n - 1].proof;
    let mut positive = None;
    let mut votes = 0;
    let mut reason = None;
    if let Some(report) = &page.report {
        for role in &report.reviews {
            for e in &role.exceptions {
                if e.group != n || e.code != code {
                    continue;
                }
                if e.verdict == "triggered" {
                    positive = Some(e.detail.clone());
                    continue;
                }
                if e.verdict != "outside" {
                    return ("blocked", Some(e.detail.clone()));
                }
                reason = Some(e.detail.clone());
                if matches!(role.role, 1 | 4 | 5) {
                    votes += 1;
                }
            }
        }
    }
    if proof.kind == "test" {
        return ("blocked", Some(proof.detail.clone()));
    }
    if positive.is_some() && (proof.kind == "outside" || reason.is_some()) {
        return ("blocked", positive);
    }
    if votes == 3 {
        return ("outside", None);
    }
    if proof.kind == "outside" || reason.is_some() {
        return ("blocked", reason.or_else(|| Some(proof.detail.clone())));
    }
    ("applied", None)
}

pub(super) fn outcome(page: &Page) -> Outcome {
    let mut all = BTreeSet::new();
    let mut excluded = BTreeSet::new();
    let mut blocked = BTreeSet::new();
    let mut active = BTreeSet::new();
    for (i, g) in page.groups.iter().enumerate() {
        for code in &g.proof.codes {
            all.insert(code);
            match disposition(page, i + 1, code).0 {
                "blocked" => blocked.insert(code.clone()),
                "outside" => excluded.insert(code.clone()),
                _ => active.insert(code),
            };
        }
    }
    // A newly discovered obligation cannot be waived by closing a discussion.
    if let Some(report) = &page.report {
        for id in &report.codes {
            if all.insert(id) {
                blocked.insert(id.clone());
            }
        }
    }
    excluded.retain(|id| !active.contains(id) && !blocked.contains(id));
    Outcome {
        total: all.len(),
        blocked,
        excluded,
    }
}

// Keep discussion bounded. The complete blocking set is computed independently of threads.
pub(super) fn record_issues(page: &mut Page, version: u32) -> Result<()> {
    for (i, g) in page.groups.iter().enumerate() {
        for code in &g.proof.codes {
            if page.threads.len() >= super::MAX_NOTES {
                return Ok(());
            }
            if let (_, Some(detail)) = disposition(page, i + 1, code) {
                // A read-only source has no diff side. Link to the checked task's acceptance anchor.
                let (anchor, location) = if g.proof.kind == "existing" {
                    let acceptance = page
                        .report
                        .as_ref()
                        .and_then(|p| p.checks.iter().find(|e| e.anchor.task == g.task))
                        .ok_or(super::Error::Invalid)?;
                    (
                        acceptance.anchor.clone(),
                        format!("{}:{} ", g.proof.path, g.proof.line),
                    )
                } else {
                    (
                        Anchor {
                            task: g.task.clone(),
                            path: g.proof.path.clone(),
                            side: "after".into(),
                            line: u32::try_from(g.proof.line).map_err(|_| super::Error::Invalid)?,
                        },
                        String::new(),
                    )
                };
                let message = format!(
                    "[{code} · #{}] {location}{}",
                    i + 1,
                    detail.chars().take(320).collect::<String>()
                );
                if !page
                    .threads
                    .iter()
                    .any(|t| t.open() && t.finding.message == message)
                {
                    page.threads.push(Thread {
                        finding: Finding {
                            anchor,
                            level: "block".into(),
                            message,
                        },
                        origin: version,
                        events: vec![],
                        manual: false,
                    });
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
