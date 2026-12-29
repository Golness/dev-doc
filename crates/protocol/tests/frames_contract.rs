use dev_doc_protocol::framing::{MAX_FRAME_BYTES, read_frame, write_frame};
use serde_json::{Value, json};
use std::error::Error;
use tokio::io::AsyncReadExt;

#[tokio::test]
async fn full_encoded_payload_follows_shared_frame_budget() -> Result<(), Box<dyn Error>> {
    let samples: Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/frames-contract.json"))?;
    for sample in samples["cases"].as_array().ok_or("cases missing")? {
        let text = sample["text"].as_str().ok_or("text missing")?;
        let repeat = usize::try_from(sample["repeat"].as_u64().ok_or("repeat missing")?)?;
        let value = json!({ "text": text.repeat(repeat) });
        let accepted = sample["accepted"].as_bool().ok_or("accepted missing")?;
        let (mut writer, mut reader) = tokio::io::duplex(MAX_FRAME_BYTES + 4);
        assert_eq!(write_frame(&mut writer, &value).await.is_ok(), accepted);
        drop(writer);
        if accepted {
            assert_eq!(read_frame::<Value>(&mut reader).await?, value);
        } else {
            let mut output = Vec::new();
            reader.read_to_end(&mut output).await?;
            assert!(output.is_empty());
        }
    }
    for bytes in [
        vec![0, 0, 0, 0],
        vec![0, 0, 0, 1, 255],
        vec![0, 0, 0, 2, b'{'],
    ] {
        assert!(read_frame::<Value>(&mut bytes.as_slice()).await.is_err());
    }
    Ok(())
}
