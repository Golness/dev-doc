use dev_doc_protocol::http::{WorkspaceCommand, WorkspaceReply};
use serde_json::{Value, from_str, from_value, to_value};
#[test]
fn shared_trace_activation() -> Result<(), serde_json::Error> {
    use dev_doc_protocol::agents::{Command, Request, Response};
    let sample: Value = from_str(include_str!("../../../tests/fixtures/trace-contract.json"))?;
    let parsed: Request = from_value(sample["caseRequest"].clone())?;
    let Command::TraceCase {
        directory,
        promote: false,
        ..
    } = parsed.command
    else {
        return Err(serde::de::Error::custom("expected trace inspection"));
    };
    let mut invalid = sample["caseRequest"].clone();
    invalid["command"]["source"] = Value::Null;
    assert!(from_value::<Request>(invalid).is_err());
    assert_eq!(
        to_value(Response::TraceCase {
            environment: "test".into(),
            directory,
            head: "1".repeat(40),
            branch: "main".into(),
            destination: "hotfix/author/2026-12-24-trace-test-123456789abc".into(),
            path: None,
            eligible: true
        })?,
        sample["caseReply"]
    );
    Ok(())
}

#[test]
fn shared_trace_source() -> Result<(), serde_json::Error> {
    let sample: Value = from_str(include_str!("../../../tests/fixtures/trace-contract.json"))?;
    let request: WorkspaceCommand = from_value(sample["request"].clone())?;
    let reply: WorkspaceReply = from_value(sample["reply"].clone())?;
    assert_eq!(to_value(request)?, sample["request"]);
    assert_eq!(to_value(reply)?, sample["reply"]);
    Ok(())
}

#[test]
fn shared_design_baseline() -> Result<(), serde_json::Error> {
    let sample: Value = from_str(include_str!(
        "../../../tests/fixtures/solution-contract.json"
    ))?;
    let request: WorkspaceCommand = from_value(sample["request"].clone())?;
    let reply: WorkspaceReply = from_value(sample["reply"].clone())?;
    assert_eq!(to_value(request)?, sample["request"]);
    assert_eq!(to_value(reply)?, sample["reply"]);
    Ok(())
}

#[test]
fn shared_task_plan() -> Result<(), serde_json::Error> {
    use dev_doc_protocol::agents::{Command, Request};
    let raw = include_str!("../../../tests/fixtures/task-plan-contract.json");
    let request: Request = from_str(raw)?;
    assert!(
        matches!(request.command, Command::TaskPlan {change, ..} if change == r#"{"action":"read"}"#)
    );
    let mut invalid: Value = from_str(raw)?;
    invalid["command"]["tasks"] = Value::Null;
    assert!(from_value::<Request>(invalid).is_err());
    Ok(())
}

#[test]
fn shared_candidate_review() -> Result<(), serde_json::Error> {
    use dev_doc_protocol::agents::{Command, Request};
    let raw = include_str!("../../../tests/fixtures/review-contract.json");
    let request: Request = from_str(raw)?;
    let Command::Coding { change, .. } = request.command else {
        return Err(serde::de::Error::custom("expected coding request"));
    };
    let data: Value = from_str(&change)?;
    assert_eq!(data["action"], "review");
    assert_eq!(data["request"]["action"], "view");
    Ok(())
}

#[test]
fn shared_coding() -> Result<(), serde_json::Error> {
    use dev_doc_protocol::agents::{Command, Request};
    let raw = include_str!("../../../tests/fixtures/coding-contract.json");
    let request: Request = from_str(raw)?;
    assert!(matches!(request.command,Command::Coding{change,..} if change==r#"{"action":"read"}"#));
    let mut invalid: Value = from_str(raw)?;
    invalid["command"]["lease"] = Value::Bool(true);
    assert!(from_value::<Request>(invalid).is_err());
    Ok(())
}

#[test]
fn shared_rule_file_change_requires_a_revision() -> Result<(), serde_json::Error> {
    let sample: Value = from_str(include_str!(
        "../../../tests/fixtures/rule-file-contract.json"
    ))?;
    let request: WorkspaceCommand = from_value(sample["request"].clone())?;
    let reply: WorkspaceReply = from_value(sample["reply"].clone())?;
    assert_eq!(to_value(request)?, sample["request"]);
    assert_eq!(to_value(reply)?, sample["reply"]);
    let display: WorkspaceReply = from_value(sample["displayReply"].clone())?;
    assert_eq!(to_value(display)?, sample["displayReply"]);
    let mut leaked = sample["displayReply"].clone();
    leaked["display"]["evidence"][0]["body"] = "rule text".into();
    assert!(from_value::<WorkspaceReply>(leaked).is_err());
    let mut stale = sample["request"].clone();
    stale["change"]["revision"] = Value::Null;
    assert!(from_value::<WorkspaceCommand>(stale).is_err());
    let mut old = sample["request"].clone();
    old["change"] =
        serde_json::json!({"action":"export","catalog":sample["request"]["change"]["catalog"]});
    assert!(from_value::<WorkspaceCommand>(old).is_err());
    Ok(())
}
