//! Private agent commands. The Worker bearer is separate from every execution token.
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FlowTarget {
    pub id: String,
    pub workspace: String,
    pub project: String,
    pub directory: String,
    pub path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub scope: String,
    pub command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    TraceCase {
        id: String,
        workspace: String,
        project: String,
        directory: String,
        promote: bool,
    },
    Delivery {
        location: FlowTarget,
        change: String,
    },
    Overview {
        id: String,
        workspace: String,
        project: String,
        after: u32,
    },
    Coding {
        target: String,
        change: String,
    },
    TaskPlan {
        target: String,
        version: String,
        change: String,
    },
    Solution {
        target: String,
        review: Option<(String, String)>,
    },
    Create {
        key: String,
        flow: Option<FlowTarget>,
        recipe: String,
        session: String,
        inputs: Vec<String>,
        reduce: bool,
        runs: u8,
    },
    Get {
        id: String,
        after: u32,
    },
    List {
        before: u32,
    },
    Cancel {
        id: String,
        attempt: u32,
        key: String,
    },
    Retry {
        id: String,
        attempt: u32,
        key: String,
    },
    Claim {
        token: String,
    },
    Renew {
        token: String,
    },
    Report {
        token: String,
        seq: u32,
        phase: String,
    },
    Release {
        token: String,
    },
    Finish {
        token: String,
        clean: bool,
        outcome: Outcome,
    },
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Outcome {
    Artifact { data: String },
    Completed { candidate: String },
    Failed { code: String, transient: bool },
    Cancelled {},
}
#[derive(Serialize)]
pub struct Event {
    pub seq: u32,
    pub attempt: u32,
    pub phase: String,
    pub step: Option<usize>,
}
#[derive(Serialize)]
pub struct Snapshot {
    pub id: String,
    pub attempt: u32,
    pub status: String,
    pub terminal: bool,
    pub revision: u32,
    pub phase: String,
    pub accepted: usize,
    pub total: usize,
    pub retryable: bool,
    pub events: Vec<Event>,
    pub result: Option<String>,
    pub error: Option<String>,
}
#[derive(Serialize)]
pub struct Grant {
    pub id: String,
    pub attempt: u32,
    pub step: usize,
    pub recipe: String,
    pub session: String,
    pub inputs: Vec<String>,
    pub reducing: bool,
    pub deadline: u64,
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Response {
    TraceCase {
        directory: String,
        environment: String,
        branch: String,
        head: String,
        destination: String,
        path: Option<String>,
        eligible: bool,
    },
    Delivery {
        data: String,
    },
    Overview {
        rows: Vec<OverviewRow>,
        next: u32,
    },
    Coding {
        job: Option<Snapshot>,
        data: Option<String>,
    },
    TaskPlan {
        job: Option<Snapshot>,
        candidate: Option<String>,
        approved: bool,
        record: Option<String>,
        revision: u32,
        confirmed: Option<i64>,
        history: Vec<u32>,
    },
    Solution {
        job: Option<Snapshot>,
        candidate: Option<String>,
        intent: Option<String>,
    },
    Snapshot {
        job: Snapshot,
    },
    List {
        items: Vec<Snapshot>,
        cursor: u32,
    },
    Claim {
        grant: Option<Grant>,
    },
    Ack {
        stop: bool,
    },
}

#[derive(Serialize)]
pub struct OverviewRow {
    pub job: Option<String>,
    pub directory: String,
    pub path: String,
    pub stage: &'static str,
    pub reason: &'static str,
    pub done: u32,
    pub total: u32,
    pub updated: i64,
    pub version: u32,
}
