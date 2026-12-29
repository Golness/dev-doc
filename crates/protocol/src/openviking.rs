//! Private OpenViking commands. Connections and absolute roots are supplied only by the Host.
use serde::{Deserialize, Serialize};
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Connection {
    pub base_url: String,
    pub auth_mode: String,
    pub account: String,
    pub user: String,
    pub root_uri: String,
    #[serde(default)]
    pub api_key: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Selection {
    pub id: String,
    pub workspace_name: String,
    pub workspace: String,
    pub directory: String,
    pub path: String,
    pub expected_project_path: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Model {
    pub model: String,
    pub api_base: String,
    #[serde(default)]
    pub dimension: Option<u32>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Vlm {
    pub source: String,
    pub model: String,
    pub api_base: String,
    #[serde(default)]
    pub provider_id: Option<String>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Management {
    pub mode: String,
    pub python_path: String,
    pub port: u16,
    pub embedding: Model,
    pub vlm: Vlm,
    pub embedding_api_key: String,
    pub vlm_api_key: String,
}
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RuleStage {
    Design,
    Coding,
    Review,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    ManagementStatus {
        #[serde(rename = "pythonPath")]
        python_path: String,
    },
    StartManaged {
        management: Management,
    },
    StopManaged,
    DoctorManaged {
        management: Management,
    },
    Check {
        connection: Connection,
    },
    StandardsRevision {
        connection: Connection,
    },
    StandardTopics {
        stage: RuleStage,
        projects: Vec<String>,
        resolve: bool,
        connection: Connection,
        paths: Vec<String>,
        codes: Vec<String>,
    },
    FindStandards {
        stage: RuleStage,
        entries: Vec<String>,
        connection: Connection,
        query: String,
    },
    Standards {
        connection: Connection,
    },
    Status {
        connection: Connection,
        selection: Selection,
    },
    Remove {
        connection: Connection,
        selection: Selection,
        #[serde(rename = "expectedUri")]
        expected_uri: String,
    },
    Import {
        connection: Connection,
        selection: Selection,
        #[serde(rename = "expectedText")]
        expected_text: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckReply {
    pub health: bool,
    pub ready: bool,
    pub initialized: bool,
    pub error: Option<crate::http::ErrorCode>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportState {
    Queued,
    Running,
    Succeeded,
    Failed,
    Interrupted,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Receipt {
    pub id: String,
    pub path: String,
    pub hash: String,
    pub state: ImportState,
    pub phase: String,
    pub original_uri: String,
    pub indexed_uri: String,
    pub error: Option<String>,
    pub attempt: i64,
    pub updated_at: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportReply {
    pub remote: Option<RemoteFile>,
    pub record: Option<Receipt>,
    pub skipped: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeStatus {
    pub running: bool,
    pub starting: bool,
    pub version: Option<String>,
    pub python_path: String,
    pub root_dir: String,
    pub error: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelCheck {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DoctorReply {
    pub ok: bool,
    pub checks: Vec<ModelCheck>,
}

/// The selected remote file, independently of local content or indexing receipts.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteFile {
    pub uri: String,
    pub exists: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RuleScene {
    pub ids: Vec<String>,
    pub when: String,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "camelCase", deny_unknown_fields)]
pub enum ProjectLookup {
    Ready {
        id: String,
        version: String,
        scopes: Vec<String>,
        required: Vec<String>,
        eligible: Vec<String>,
        scenes: Vec<RuleScene>,
        #[serde(rename = "readAlso")]
        read_also: std::collections::BTreeMap<String, Vec<String>>,
    },
    Missing,
    Unsupported,
    Unregistered,
    Ambiguous,
    Invalid,
    Inactive,
}

/// The complete encoded response, including keys, paths and JSON escaping.
pub const MAX_STANDARDS_BYTES: usize = 2 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandardsReply {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locations: Option<std::collections::BTreeMap<String, Vec<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectLookup>,
    pub revision: String,
    pub files: Vec<StandardFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog: Option<crate::http::RuleCatalog>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StandardFile {
    pub path: String,
    pub text: String,
}

pub const MAX_SERVICE_URL_BYTES: usize = 2048;
pub const MAX_SECRET_BYTES: usize = 4096;
pub const MAX_EMBEDDING_DIMENSION: u32 = 65536;
pub const MAX_MODEL_NAME_BYTES: usize = 512;
pub const RESOURCE_ROOT: &str = "viking://resources/dev-doc";

/// The Host uses these identifiers to supply general model checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckId {
    EmbeddingModel,
    TextModel,
    VisionModel,
}
