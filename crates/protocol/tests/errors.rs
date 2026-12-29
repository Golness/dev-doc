use dev_doc_protocol::http::{self, Error};
use dev_doc_protocol::{
    control,
    openviking::{self, CheckId},
};
use serde_json::{Value, json};

#[test]
fn worker_routes_and_errors_match_the_host_contract() -> Result<(), serde_json::Error> {
    let samples: Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/worker-errors.json"))?;
    assert_eq!(
        samples["routes"],
        json!({
            "ready":http::READY_PATH, "workspace":http::WORKSPACE_PATH,
            "cancel":http::CANCEL_PATH, "openviking":http::OPENVIKING_PATH, "agentJobs":http::JOBS_PATH,
        })
    );
    assert_eq!(samples["requestIdHeader"], http::REQUEST_ID_HEADER);
    assert_eq!(
        samples["identityBytes"],
        json!({
            "instance": control::INSTANCE_BYTES,
            "secret": control::SECRET_BYTES,
            "request": http::REQUEST_ID_BYTES,
        })
    );
    assert_eq!(samples["workspaceFieldBytes"], http::MAX_WORKSPACE_ID_BYTES);
    assert_eq!(
        samples["workspaceFieldBytes"],
        http::MAX_WORKSPACE_PATH_BYTES
    );
    assert_eq!(
        samples["modelChecks"],
        json!({
            "embedding": CheckId::EmbeddingModel,
            "text": CheckId::TextModel,
            "vision": CheckId::VisionModel,
        })
    );
    assert_eq!(
        samples["openViking"],
        json!({
            "urlBytes": openviking::MAX_SERVICE_URL_BYTES,
            "secretBytes": openviking::MAX_SECRET_BYTES,
            "dimension": openviking::MAX_EMBEDDING_DIMENSION,
            "modelNameBytes": openviking::MAX_MODEL_NAME_BYTES,
            "root": openviking::RESOURCE_ROOT,
        })
    );
    let known: Vec<String> = serde_json::from_value(samples["known"].clone())?;
    for code in known {
        let value = json!({"error": code});
        let failure: Error = serde_json::from_value(value.clone())?;
        assert_eq!(serde_json::to_value(failure)?, value);
    }
    let rejected: Vec<Value> = serde_json::from_value(samples["rejected"].clone())?;
    for value in rejected {
        assert!(serde_json::from_value::<Error>(value).is_err());
    }
    Ok(())
}
