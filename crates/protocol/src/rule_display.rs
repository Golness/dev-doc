//! Private page projection. No document bodies, catalog files or raw model responses.
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Display {
    pub library: String,
    pub rows: Vec<Row>,
    pub evidence: Vec<Evidence>,
    pub stats: Stats,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Row {
    pub id: String,
    pub sources: Vec<Source>,
    pub decision: Decision,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<Category>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manually_excluded: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Evidence {
    pub id: String,
    pub quote: String,
    pub reason: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Stats {
    pub discovery_ms: u32,
    pub judgment_ms: u32,
    pub activity: Activity,
    pub facts: u32,
    pub scenes: u32,
    pub calls: u32,
    pub duplicates: u32,
    pub tokens: Option<u32>,
    pub documents: u32,
    pub searches: u32,
    pub topics: u32,
    pub read: u32,
    pub search_ms: u32,
    pub agent_ms: u32,
    pub total_ms: u32,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Required,
    Scene,
    Requirement,
    Design,
    Semantic,
    Read,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Decision {
    Required,
    Confirmed,
    Pending,
    Negative,
    OtherStage,
    Excluded,
    Invalid,
    Outside,
    Unchecked,
    Unverified,
    Unread,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Category {
    Unmet,
    Exception,
    Background,
    Stage,
    Absent,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Activity {
    Discovery,
    Evidence,
    Search,
    Load,
    Judgment,
    Read,
    Submitted,
}
