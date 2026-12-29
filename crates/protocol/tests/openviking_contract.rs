use dev_doc_protocol::openviking::{
    CheckReply, Command, DoctorReply, ImportReply, RuntimeStatus, StandardsReply,
};
use serde_json::{Value, json};
use std::error::Error;

#[test]
fn private_import_commands_follow_shared_samples() -> Result<(), Box<dyn Error>> {
    let samples: Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/openviking-contract.json"
    ))?;
    let project: dev_doc_protocol::openviking::ProjectLookup =
        serde_json::from_value(samples["projectLookup"].clone())?;
    assert_eq!(serde_json::to_value(project)?, samples["projectLookup"]);
    for sample in samples["resolverCommands"]
        .as_array()
        .ok_or("missing resolver commands")?
    {
        let mut command = sample.clone();
        command["connection"] = samples["connection"].clone();
        let parsed: Command = serde_json::from_value(command.clone())?;
        assert_eq!(serde_json::to_value(parsed)?, command);
        if sample.get("stage").is_some() {
            let mut invalid = command.clone();
            invalid["stage"] = "other".into();
            assert!(serde_json::from_value::<Command>(invalid).is_err());
            let mut missing = command.clone();
            missing
                .as_object_mut()
                .ok_or("missing command")?
                .remove("stage");
            assert!(serde_json::from_value::<Command>(missing).is_err());
        }
        command["uri"] = "viking://resources/other".into();
        assert!(serde_json::from_value::<Command>(command).is_err());
    }
    for operation in samples["operations"]
        .as_array()
        .ok_or("missing operations")?
    {
        let mut command = json!({"operation":operation, "connection":samples["connection"]});
        if operation != "check" && operation != "standards" {
            command["selection"] = samples["selection"].clone();
        }
        if operation == "import" {
            command["expectedText"] = "# 文档".into();
        }
        if operation == "remove" {
            command["expectedUri"] = samples["removal"]["expectedUri"].clone();
        }
        let parsed: Command = serde_json::from_value(command.clone())?;
        assert_eq!(serde_json::to_value(parsed)?, command);
        let mut malformed = command.clone();
        malformed["connection"]["authMode"] = samples["invalidEnums"]["authMode"].clone();
        assert!(serde_json::from_value::<Command>(malformed).is_err());
        for field in samples["invalidConnectionFields"]
            .as_array()
            .ok_or("missing invalid fields")?
        {
            let mut invalid = command.clone();
            invalid["connection"][field.as_str().ok_or("invalid field")?] = "injected".into();
            assert!(serde_json::from_value::<Command>(invalid).is_err());
        }
        if operation != "check" && operation != "standards" {
            for field in samples["invalidSelectionFields"]
                .as_array()
                .ok_or("missing selection fields")?
            {
                let mut invalid = command.clone();
                invalid["selection"][field.as_str().ok_or("invalid field")?] = "injected".into();
                assert!(serde_json::from_value::<Command>(invalid).is_err());
            }
        }
        command["unexpected"] = true.into();
        assert!(serde_json::from_value::<Command>(command).is_err());
    }
    for operation in ["startManaged", "doctorManaged"] {
        let value = json!({"operation":operation,"management":samples["management"]});
        let _: Command = serde_json::from_value(value.clone())?;
        let mut malformed = value.clone();
        malformed["management"]["mode"] = samples["invalidEnums"]["mode"].clone();
        assert!(serde_json::from_value::<Command>(malformed).is_err());
        let mut malformed = value.clone();
        malformed["management"]["vlm"]["source"] = samples["invalidEnums"]["source"].clone();
        assert!(serde_json::from_value::<Command>(malformed).is_err());
        let mut invalid = value;
        invalid["management"]["rootDir"] = "injected".into();
        assert!(serde_json::from_value::<Command>(invalid).is_err());
    }
    let _: Command =
        serde_json::from_value(json!({"operation":"managementStatus","pythonPath":"python"}))?;
    let _: Command = serde_json::from_value(json!({"operation":"stopManaged"}))?;
    let standards: StandardsReply = serde_json::from_value(samples["standards"].clone())?;
    assert_eq!(serde_json::to_value(standards)?, samples["standards"]);
    let runtime: RuntimeStatus = serde_json::from_value(samples["runtime"].clone())?;
    assert_eq!(serde_json::to_value(runtime)?, samples["runtime"]);
    let doctor: DoctorReply = serde_json::from_value(samples["doctor"].clone())?;
    assert_eq!(serde_json::to_value(doctor)?, samples["doctor"]);
    let check: CheckReply = serde_json::from_value(samples["check"].clone())?;
    assert_eq!(serde_json::to_value(check)?, samples["check"]);
    for field in ["empty", "receipt", "absent"] {
        let reply: ImportReply = serde_json::from_value(samples[field].clone())?;
        assert_eq!(serde_json::to_value(reply)?, samples[field]);
    }
    let mut invalid = samples["receipt"].clone();
    invalid["record"]["state"] = "uploaded-but-not-indexed".into();
    assert!(serde_json::from_value::<ImportReply>(invalid).is_err());
    Ok(())
}
