use dev_doc_protocol::agents::Request;
use serde_json::json;

#[test]
fn shared_command_is_closed() -> Result<(), serde_json::Error> {
    let data = include_str!("../../../tests/fixtures/agent-contract.json");
    let _: Request = serde_json::from_str(data)?;
    let mut v: serde_json::Value = serde_json::from_str(data)?;
    v["command"]["prompt"] = json!("forbidden");
    assert!(serde_json::from_value::<Request>(v).is_err());
    Ok(())
}

#[test]
fn overview_contract() -> Result<(), serde_json::Error> {
    use dev_doc_protocol::agents::{OverviewRow, Response};
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/overview-contract.json"
    ))?;
    let mut request = fixture["request"].clone();
    let _: Request = serde_json::from_value(request.clone())?;
    request["command"]["directory"] = json!("other");
    assert!(serde_json::from_value::<Request>(request).is_err());
    let result = Response::Overview {
        rows: vec![OverviewRow {
            job: None,
            directory: "local-docs".into(),
            path: "图书标签管理优化-需求文档.md".into(),
            stage: "coding",
            reason: "blocker",
            done: 2,
            total: 2,
            updated: 1_750_000_000_000,
            version: 2,
        }],
        next: 0,
    };
    assert_eq!(serde_json::to_value(result)?, fixture["response"]);
    Ok(())
}
#[test]
fn delivery_contract() -> Result<(), serde_json::Error> {
    use dev_doc_protocol::agents::Response;
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/delivery-contract.json"
    ))?;
    let mut command = fixture["request"].clone();
    let _: Request = serde_json::from_value(command.clone())?;
    command["command"]["location"]["grant"] = json!(true);
    assert!(serde_json::from_value::<Request>(command).is_err());
    let data = fixture["response"]["data"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    assert_eq!(
        serde_json::to_value(Response::Delivery { data })?,
        fixture["response"]
    );
    Ok(())
}
