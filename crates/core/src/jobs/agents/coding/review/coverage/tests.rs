use super::super::{File, Report};
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Sample {
    proof: Group,
    role: Round,
}
fn sample() -> Result<Sample> {
    Ok(serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/fixtures/rule-proof-contract.json"
    )))?)
}
fn batch() -> Result<Page> {
    let Sample { proof, role } = sample()?;
    let codes = proof.codes.clone();
    Ok(Page {
        groups: vec![Subject {
            task: "one".into(),
            proof,
        }],
        files: vec![File {
            path: "src/Service.ts".into(),
            before: None,
            after: "validate(input)".into(),
        }],
        threads: vec![],
        repair: None,
        report: Some(Report {
            summary: "check".into(),
            backend: "fixture".into(),
            tokens: None,
            checks: vec![],
            codes,
            reviews: vec![role],
        }),
    })
}
#[test]
fn a_hundred_codes_do_not_need_a_hundred_discussions() -> Result<()> {
    let mut p = batch()?;
    let report = p.report.as_mut().ok_or(super::super::Error::Invalid)?;
    report.reviews[0].exceptions = report
        .codes
        .iter()
        .map(|code| Exception {
            code: code.clone(),
            verdict: "missing".into(),
            group: 1,
            detail: "Missing validation".into(),
        })
        .collect();
    record_issues(&mut p, 1)?;
    assert_eq!(p.threads.len(), 64);
    assert_eq!(outcome(&p).blocked.len(), 100);
    p.threads.clear();
    assert_eq!(outcome(&p).blocked.len(), 100);
    Ok(())
}
#[test]
fn all_roles_must_cover_their_scope_and_read_exceptions() -> Result<()> {
    let p = batch()?;
    let Sample { proof, mut role } = sample()?;
    assert!(validate(&p, &role, &proof.codes).is_ok());
    assert!(validate(&p, &role, &proof.codes[..99]).is_err());
    for n in 1..=5 {
        role.role = n;
        role.covered.clear();
        role.exceptions.clear();
        assert!(validate(&p, &role, &proof.codes).is_err());
    }
    role.role = 2;
    role.covered.push(1);
    assert!(validate(&p, &role, &proof.codes).is_ok());
    let mut p = p;
    p.groups[0].proof.line = 2;
    assert!(validate(&p, &role, &proof.codes).is_err());
    Ok(())
}
#[test]
fn only_consistent_independent_evidence_excludes_a_code() -> Result<()> {
    let mut p = batch()?;
    let id = "DEV-TEST-100";
    assert!(outcome(&p).blocked.contains(id));
    for role in 2..=5 {
        let mut r = sample()?.role;
        r.role = role;
        if role == 2 || role == 3 {
            r.exceptions.clear();
        }
        p.report
            .as_mut()
            .ok_or(super::super::Error::Invalid)?
            .reviews
            .push(r);
    }
    let status = outcome(&p);
    assert_eq!(status.total, 100);
    assert!(status.excluded.contains(id));
    assert!(status.blocked.is_empty());
    p.groups.push(Subject {
        task: "two".into(),
        proof: sample()?.proof,
    });
    assert!(outcome(&p).excluded.is_empty());
    p.groups[1].proof.kind = "test".into();
    assert_eq!(outcome(&p).blocked.len(), 100);
    p.groups.pop();
    let mut counter = sample()?.role.exceptions.remove(0);
    counter.verdict = "violation".into();
    p.report
        .as_mut()
        .ok_or(super::super::Error::Invalid)?
        .reviews[2]
        .exceptions
        .push(counter);
    assert!(outcome(&p).excluded.is_empty());
    assert!(outcome(&p).blocked.contains(id));
    p.report
        .as_mut()
        .ok_or(super::super::Error::Invalid)?
        .codes
        .push("DEV-NEW-001".into());
    assert!(outcome(&p).blocked.contains("DEV-NEW-001"));
    Ok(())
}
