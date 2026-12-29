use dev_doc_protocol::http::{BranchKind, CreationInput};
use std::error::Error;

#[test]
fn branch_kinds_follow_shared_wire_samples() -> Result<(), Box<dyn Error>> {
    let samples: serde_json::Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/branch-contract.json"))?;
    let valid = samples["valid"].as_array().ok_or("valid samples missing")?;
    for sample in valid {
        let input: CreationInput = serde_json::from_value(sample["input"].clone())?;
        let prefix = match input.branch_kind {
            BranchKind::Feature => "feature/",
            BranchKind::Hotfix => "hotfix/",
        };
        assert!(
            sample["branch"]
                .as_str()
                .ok_or("branch missing")?
                .starts_with(prefix)
        );
    }
    for kind in samples["invalidKinds"]
        .as_array()
        .ok_or("invalid samples missing")?
    {
        let mut input = valid[0]["input"].clone();
        input["branchKind"] = kind.clone();
        assert!(serde_json::from_value::<CreationInput>(input).is_err());
    }
    let mut input = valid[0]["input"].clone();
    input
        .as_object_mut()
        .ok_or("input missing")?
        .remove("branchKind");
    assert!(serde_json::from_value::<CreationInput>(input).is_err());
    Ok(())
}
