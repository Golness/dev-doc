use super::*;

fn submit(store: &mut Store, cmd: Command, now: u64) -> Result<Reply> {
    let tx = store
        .db
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let reply = dispatch(&tx, "scope", &store.instance, cmd, now)?;
    tx.commit()?;
    Ok(reply)
}
fn create() -> Command {
    Command::Create {
        flow: None,
        key: "k".into(),
        plan: Plan {
            recipe: "fixture.v1".into(),
            session: "s".into(),
            inputs: vec!["ref".into()],
            reduce: false,
            max_runs: 2,
        },
    }
}
fn claim(c: &str) -> Command {
    Command::Claim {
        token: c.repeat(64),
    }
}
fn fail(c: &str) -> Command {
    Command::Update {
        token: c.repeat(64),
        action: Action::Finish {
            outcome: Finish::Failure {
                code: "START_TEMPORARY".into(),
                transient: true,
            },
            clean: true,
        },
    }
}
#[test]
fn backoff_and_attempt_limits_survive_restart() -> Result<()> {
    let dir = tempfile::tempdir().map_err(|_| Error::Invalid)?;
    let path = dir.path().join("state.db");
    let mut db = Store::open(&path, "old".into())?;
    let Reply::Snapshot(first) = submit(&mut db, create(), 1)? else {
        return Err(Error::Invalid);
    };
    submit(&mut db, claim("a"), 2)?;
    submit(&mut db, fail("a"), 3)?;
    drop(db);
    let mut db = Store::open(&path, "new".into())?;
    assert!(matches!(
        submit(&mut db, claim("b"), 4)?,
        Reply::Claim(None)
    ));
    let Reply::Claim(Some(grant)) = submit(&mut db, claim("b"), 3000)? else {
        return Err(Error::Invalid);
    };
    assert_eq!(grant.attempt, 1);
    submit(&mut db, fail("b"), 3001)?;
    let Reply::Snapshot(last) = submit(
        &mut db,
        Command::Get {
            id: first.id,
            after: 0,
        },
        5000,
    )?
    else {
        return Err(Error::Invalid);
    };
    assert_eq!(last.status, "failed");
    assert!(last.events.iter().any(|event| event.phase == "retry_wait"));
    assert!(last.retryable);
    Ok(())
}
#[test]
fn expired_lease_blocks_replay_and_stale_completion() -> Result<()> {
    let mut db = Store::open(Path::new(":memory:"), "i".into())?;
    let Reply::Snapshot(job) = submit(&mut db, create(), 0)? else {
        return Err(Error::Invalid);
    };
    submit(&mut db, claim("a"), 1)?;
    let get = || Command::Get {
        id: job.id.clone(),
        after: 0,
    };
    let Reply::Snapshot(lost) = submit(&mut db, get(), 46000)? else {
        return Err(Error::Invalid);
    };
    assert_eq!(lost.phase, "owner_lost");
    assert!(!lost.retryable);
    assert!(matches!(
        submit(&mut db, fail("a"), 47000),
        Err(Error::Conflict)
    ));
    assert!(matches!(
        submit(
            &mut db,
            Command::Retry {
                id: job.id.clone(),
                attempt: 1,
                key: "retry".into()
            },
            48000
        ),
        Err(Error::Conflict)
    ));
    let Reply::Snapshot(after) = submit(&mut db, get(), 49000)? else {
        return Err(Error::Invalid);
    };
    assert_eq!(lost.revision, after.revision);
    Ok(())
}
#[test]
fn rejected_event_rolls_back_admission() -> Result<()> {
    let mut db = Store::open(Path::new(":memory:"), "i".into())?;
    db.db.execute_batch("CREATE TRIGGER reject_event BEFORE INSERT ON agent_events BEGIN SELECT RAISE(ABORT,'test'); END;")?;
    assert!(matches!(
        submit(&mut db, create(), 1),
        Err(Error::Storage(_))
    ));
    db.db.execute_batch("DROP TRIGGER reject_event;")?;
    let Reply::List(items, _) = submit(&mut db, Command::List { before: 0 }, 2)? else {
        return Err(Error::Invalid);
    };
    assert!(items.is_empty());
    submit(&mut db, create(), 3)?;
    Ok(())
}

#[test]
fn coding_is_serial_and_cancellation_discards_late_artifacts() -> Result<()> {
    let mut db = Store::open(Path::new(":memory:"), "one".into())?;
    let plan = || Plan {
        recipe: coding::RECIPE.into(),
        session: "session".into(),
        inputs: vec!["a".into(), "b".into()],
        reduce: false,
        max_runs: 1,
    };
    assert!(matches!(
        db.execute(
            "scope",
            Command::Create {
                flow: None,
                key: "bypass".into(),
                plan: plan()
            }
        ),
        Err(Error::Invalid)
    ));
    let Reply::Snapshot(job) = submit(
        &mut db,
        Command::Create {
            flow: None,
            key: "test".into(),
            plan: plan(),
        },
        0,
    )?
    else {
        return Err(Error::Invalid);
    };
    assert!(matches!(
        submit(&mut db, claim("a"), 1)?,
        Reply::Claim(Some(Grant { step: 0, .. }))
    ));
    assert!(matches!(
        submit(&mut db, claim("b"), 2)?,
        Reply::Claim(None)
    ));
    let Reply::Snapshot(stopping) = submit(
        &mut db,
        Command::Cancel {
            id: job.id.clone(),
            attempt: 1,
            key: "stop".into(),
        },
        3,
    )?
    else {
        return Err(Error::Invalid);
    };
    assert_eq!(stopping.status, "cancelling");
    let update = || Command::Update {
        token: "a".repeat(64),
        action: Action::Finish {
            clean: true,
            outcome: Finish::Artifact("late".into()),
        },
    };
    assert!(matches!(
        submit(&mut db, update(), 4)?,
        Reply::Ack { stop: true }
    ));
    assert!(matches!(
        submit(&mut db, update(), 5)?,
        Reply::Ack { stop: true }
    ));
    let Reply::Snapshot(done) = submit(
        &mut db,
        Command::Get {
            id: job.id,
            after: 0,
        },
        6,
    )?
    else {
        return Err(Error::Invalid);
    };
    assert_eq!(
        (done.status, done.accepted, done.retryable),
        ("interrupted", 0, false)
    );
    assert!(matches!(
        submit(&mut db, claim("c"), 7)?,
        Reply::Claim(None)
    ));
    Ok(())
}

#[test]
fn solution_publication_replay_requires_the_same_successful_intent() -> Result<()> {
    for decision in ["published", "discard"] {
        let dir = tempfile::tempdir().map_err(|_| Error::Invalid)?;
        let path = dir.path().join("state.db");
        crate::adapters::sqlite::Settings::open(&path).map_err(|_| Error::Invalid)?;
        let mut db = Store::open(&path, "one".into())?;
        let flow = FlowTarget {
            id: "w".into(),
            workspace: dir.path().to_str().ok_or(Error::Invalid)?.to_owned(),
            project: "docs".into(),
            directory: "example".into(),
            path: "example-需求文档.md".into(),
        };
        let scope = hash(serde_json::to_vec(&("owner", &flow.id, &flow.workspace))?);
        let target = hash(serde_json::to_vec(&(
            &scope,
            &flow.directory,
            &flow.path,
            &flow.project,
        ))?);
        let reference = format!("{}.{}", target, hash("permission"));
        let plan = Plan {
            recipe: solutions::RECIPE.into(),
            session: "session".into(),
            inputs: vec![reference.clone()],
            reduce: false,
            max_runs: 1,
        };
        let Reply::Snapshot(job) = db.execute(
            &scope,
            Command::Create {
                plan,
                flow: Some(flow),
                key: "design".into(),
            },
        )?
        else {
            return Err(Error::Invalid);
        };
        db.execute(&scope, claim("a"))?;
        let artifact = serde_json::json!({
            "reference":reference,"version":hash("version"),"head":"a".repeat(40),
            "sections":[{"title":"Title","body":"Design","lines":[1],"sources":[1]}],
            "evidence":[{"path":"src/Example.java","start":1,"end":1}]
        });
        db.execute(
            &scope,
            Command::Update {
                token: "a".repeat(64),
                action: Action::Finish {
                    outcome: Finish::Artifact(artifact.to_string()),
                    clean: true,
                },
            },
        )?;
        let review = |id: &str, action: &str| Command::Solution {
            target: target.clone(),
            review: Some((id.to_owned(), action.to_owned())),
        };
        let mark = |action: &str| review(&job.id, action);
        assert!(matches!(
            db.execute(&scope, mark("published")),
            Err(Error::Conflict)
        ));
        let digest = hash("saved design");
        db.execute(&scope, mark(&digest))?;
        db.execute(&scope, mark(decision))?;
        let replay = db.execute(&scope, mark("published"));
        if decision == "published" {
            assert!(
                matches!(replay?, Reply::Solution { candidate: None, intent: Some(value), .. } if value == digest)
            );
        } else {
            assert!(matches!(replay, Err(Error::Conflict)));
        }
        assert!(matches!(
            db.execute(&scope, review("other", "published")),
            Err(Error::Conflict)
        ));
        assert!(matches!(
            db.execute(&scope, mark("discard")),
            Err(Error::Conflict)
        ));
    }
    Ok(())
}
