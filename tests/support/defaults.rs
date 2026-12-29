// The shipped template permits standalone line comments only, just like the Host.
fn packaged_defaults() -> std::result::Result<serde_json::Value, serde_json::Error> {
    let raw = include_str!("../../dev-doc.defaults.jsonc");
    let json = raw
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    serde_json::from_str(&json)
}
