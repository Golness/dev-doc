use dev_doc_protocol::http::{WorkspaceCommand, WorkspaceReply};
use std::error::Error;

#[test]
fn files_follow_shared_wire_samples() -> Result<(), Box<dyn Error>> {
    let samples: serde_json::Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/files-contract.json"))?;
    for key in [
        "rules",
        "change",
        "list",
        "read",
        "write",
        "createWriting",
        "saveWriting",
        "putRequirement",
        "replaceRequirement",
        "putImage",
        "readImage",
    ] {
        let mut command = samples[key].clone();
        let object = command.as_object_mut().ok_or("command missing")?;
        object.remove("workspaceId");
        object.insert("id".into(), "a".into());
        object.insert("workspace".into(), "C:/workspace".into());
        let _: WorkspaceCommand = serde_json::from_value(command)?;
    }
    for key in [
        "selection",
        "receipt",
        "files",
        "empty",
        "text",
        "requirementStored",
        "imageStored",
        "image",
    ] {
        let reply: WorkspaceReply = serde_json::from_value(samples[key].clone())?;
        assert_eq!(serde_json::to_value(reply)?, samples[key]);
    }
    for invalid in samples["invalid"]
        .as_array()
        .ok_or("invalid samples missing")?
    {
        // Browser-supplied authority is rejected by Host before constructing a private command.
        if invalid.get("workspace").is_some() {
            continue;
        }
        let mut command = invalid.clone();
        let object = command.as_object_mut().ok_or("command missing")?;
        object.remove("workspaceId");
        object.insert("id".into(), "a".into());
        object.insert("workspace".into(), "C:/workspace".into());
        assert!(serde_json::from_value::<WorkspaceCommand>(command).is_err());
    }
    for key in ["read", "write"] {
        let mut command = samples[key].clone();
        let object = command.as_object_mut().ok_or("command missing")?;
        object.remove("workspaceId");
        object.remove("expectedProjectPath");
        object.insert("id".into(), "a".into());
        object.insert("workspace".into(), "C:/workspace".into());
        assert!(serde_json::from_value::<WorkspaceCommand>(command).is_err());
    }
    assert!(
        serde_json::from_value::<WorkspaceCommand>(serde_json::json!({
            "operation": "readFile", "id": "a", "workspace": "C:/workspace", "directory": "guide"
        }))
        .is_err()
    );
    Ok(())
}
