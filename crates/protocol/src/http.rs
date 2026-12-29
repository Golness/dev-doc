//! Internal HTTP request, response, error and SSE wire representations.

use serde::{Deserialize, Serialize};

pub const AGENT_BODY_BYTES: usize = 512 * 1024;
pub const MAX_BODY_BYTES: usize = 12 * 1024 * 1024;
pub const REQUEST_ID_BYTES: usize = 16;
pub const MAX_WORKSPACE_ID_BYTES: usize = 4096;
pub const MAX_WORKSPACE_PATH_BYTES: usize = 4096;
pub const REQUEST_ID_HEADER: &str = "x-devdoc-request-id";
pub const JOBS_PATH: &str = "/internal/v1/agent-jobs";
pub const READY_PATH: &str = "/internal/v1/ready";
pub const WORKSPACE_PATH: &str = "/internal/v1/workspace";
pub const CANCEL_PATH: &str = "/internal/v1/cancel";
pub const OPENVIKING_PATH: &str = "/internal/v1/openviking";

/// Private readiness response; Host checks protocol, instance and bundle identity before serving UI.
#[derive(Debug, Serialize, Deserialize)]
pub struct Ready {
    pub version: u32,
    pub instance: String,
    pub bundle_version: String,
}

/// Stable error code only; raw paths, credentials and diagnostics do not cross this boundary.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Error {
    pub error: ErrorCode,
}

/// Public identifiers are independent of diagnostics and enum ordering.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    NotFound,
    WorkerUnauthorized,
    InvalidInput,
    WorkerBusy,
    ImageSaveUnconfirmed,
    ImageInvalid,
    ImageTooLarge,
    ImageConflict,
    FileRecoveryRequired,
    OperationCancelled,
    FileBudgetExceeded,
    FileNotFound,
    FileTooLarge,
    UnsupportedFile,
    InvalidRuleFile,
    FileSaveUnconfirmed,
    FileChanged,
    DirectoryExists,
    GitUnavailable,
    GitFailed,
    GitTimeout,
    GitChanged,
    BranchExists,
    BranchUnavailable,
    DirectoryFailedBranchCreated,
    InvalidPath,
    PathOutsideWorkspace,
    DirectoryNotFound,
    DirectoryBudgetExceeded,
    WorkspaceOperationFailed,
    WorkerClosed,
    AgentInvalid,
    AgentBusy,
    AgentMissing,
    AgentConflict,
    AgentStorage,
    OvAuth,
    OvBranchDateRequired,
    OvBusy,
    OvConfigInvalid,
    OvConfigPathInvalid,
    OvConfigWriteFailed,
    OvConflict,
    OvDestinationInvalid,
    OvEmbeddingDimensionMismatch,
    OvGeneralModelUnavailable,
    OvIdentityMismatch,
    OvIndexFailed,
    OvInterrupted,
    OvInvalidResponse,
    OvInvalidState,
    OvModelConfigRequired,
    OvModelHttpFailed,
    OvModelNetworkFailed,
    OvModelResponseInvalid,
    OvModelResponseTooLarge,
    OvModelTimeout,
    OvNotInstalled,
    OvNotReady,
    OvOriginalMismatch,
    OvPortInUse,
    OvProcessExited,
    OvProcessFailed,
    OvProcessTimeout,
    OvPythonNotFound,
    OvPythonPathInvalid,
    OvReceiptFailed,
    OvRemoteNotFile,
    OvRemoteStartForbidden,
    OvRemoveFailed,
    OvResponseTooLarge,
    OvStaleAttempt,
    OvStartTimeout,
    OvStopFailed,
    OvStorage,
    OvTargetChanged,
    OvTaskFailed,
    OvTimeout,
    OvUnavailable,
    OvUpstream,
    OvVersionInvalid,
    OvSourceUnavailable,
}

/// Compare and exchange an entire skill's non-secret settings.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SkillUpdate {
    pub expected: u32,
    pub document: String,
}

/// Only the Host may supply the canonical registered workspace path.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum WorkspaceCommand {
    SkillSettings {
        id: String,
        workspace: String,
        name: String,
        update: Option<SkillUpdate>,
    },
    InspectSource {
        id: String,
        workspace: String,
        head: String,
        source: String,
    },
    Solution {
        id: String,
        workspace: String,
        directory: String,
        path: String,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
        action: SolutionAction,
    },
    ApplicableRules {
        id: String,
        workspace: String,
        directory: String,
        path: String,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
        change: Box<RuleChange>,
    },
    ReplaceRequirement {
        id: String,
        workspace: String,
        directory: String,
        branch: String,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: String,
        serial: String,
        body: String,
        comments: String,
        attachments: String,
        raw: String,
    },
    PutRequirement {
        id: String,
        workspace: String,
        directory: String,
        branch: String,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
        part: String,
        base64: String,
    },
    PutImage {
        id: String,
        workspace: String,
        directory: String,
        path: String,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
        base64: String,
    },
    ReadImage {
        id: String,
        workspace: String,
        directory: String,
        path: String,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
        source: String,
    },
    ChangeEntry {
        id: String,
        workspace: String,
        directory: String,
        path: String,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
        change: EntryChange,
    },
    ListFiles {
        id: String,
        workspace: String,
        directory: String,
    },
    ReadFile {
        id: String,
        workspace: String,
        directory: String,
        path: String,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
    },
    WriteFile {
        id: String,
        workspace: String,
        directory: String,
        path: String,
        text: String,
        #[serde(rename = "expectedText", deserialize_with = "required_nullable_text")]
        expected_text: Option<String>,
        #[serde(
            default,
            rename = "expectedBranch",
            skip_serializing_if = "Option::is_none"
        )]
        expected_branch: Option<String>,
        #[serde(rename = "expectedProjectPath")]
        expected_project_path: String,
    },
    CreationContext {
        id: String,
        workspace: String,
    },
    CreateDirectory {
        id: String,
        workspace: String,
        input: CreationInput,
    },
    Inspect {
        id: String,
        workspace: String,
    },
    SetProjectPath {
        id: String,
        workspace: String,
        #[serde(rename = "projectPath")]
        project_path: String,
    },
    ResolveDirectory {
        id: String,
        workspace: String,
        directory: String,
    },
}

#[test]
fn skill_settings_cross_boundary_sample() -> Result<(), serde_json::Error> {
    let sample: serde_json::Value =
        serde_json::from_str(include_str!("../../../tests/fixtures/skill-settings.json"))?;
    let request: WorkspaceCommand = serde_json::from_value(sample["request"].clone())?;
    let reply: WorkspaceReply = serde_json::from_value(sample["reply"].clone())?;
    assert_eq!(serde_json::to_value(request)?, sample["request"]);
    assert_eq!(serde_json::to_value(reply)?, sample["reply"]);
    let mut invalid = sample["request"].clone();
    invalid["update"]["password"] = serde_json::json!("forbidden");
    assert!(serde_json::from_value::<WorkspaceCommand>(invalid).is_err());
    Ok(())
}

/// Closed branch purposes accepted by creation and reported by identity parsing.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BranchKind {
    Feature,
    Hotfix,
}

/// Creation draft with the preflight values the domain must recheck before side effects.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreationInput {
    pub developer: String,
    /// Calendar date in YYYY-MM-DD format, validated by the domain.
    pub date: String,
    pub title: String,
    pub create_branch: bool,
    pub branch_kind: BranchKind,
    /// Context branch and commit; None includes non-repositories and incomplete Git states.
    pub expected_branch: Option<String>,
    pub expected_head: Option<String>,
    /// Saved document root relative to the registered workspace.
    pub expected_project_path: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Parsed branch metadata; developer is absent in supported legacy names.
pub struct BranchIdentity {
    pub branch_kind: Option<BranchKind>,
    pub developer: Option<String>,
    pub date: String,
    pub title: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Listed document directory; path is relative to the configured document root.
pub struct Directory {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "camelCase", deny_unknown_fields)]
pub enum ProjectIdentity {
    Declared {
        id: String,
    },
    Names {
        git: Option<String>,
        directory: Option<String>,
    },
    Invalid,
    Duplicate,
    Unreadable,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
/// Closed Worker replies; only Resolved contains an absolute path and is consumed by Host.
pub enum WorkspaceReply {
    SkillSettings {
        revision: u32,
        document: Option<String>,
        conflict: bool,
    },
    SolutionBaseline {
        branch: String,
        head: String,
        version: String,
        matched: bool,
        exists: bool,
        roots: Vec<String>,
    },
    SolutionFiles {
        paths: Vec<String>,
    },
    SolutionSource {
        text: String,
    },
    SolutionSaved,
    RuleDisplay {
        display: Option<Box<crate::rule_display::Display>>,
    },
    ApplicableRules {
        selected: Vec<String>,
        added: Vec<String>,
        excluded: Vec<String>,
        initialized: bool,
        requirement: String,
        design: String,
        identity: ProjectIdentity,
        #[serde(rename = "documentRevision")]
        document_revision: String,
        fingerprint: Option<String>,
        verification: RuleVerification,
        pending: Option<RuleDecision>,
        revision: String,
    },
    RequirementStored {
        source: String,
    },
    ImageStored {
        source: String,
    },
    Image {
        base64: String,
        #[serde(rename = "contentType")]
        content_type: String,
    },
    EntryChanged {
        path: String,
    },
    Files {
        files: Vec<DocumentFile>,
    },
    File {
        text: String,
    },
    Context {
        snapshot: Box<WorkspaceReply>,
        repository: bool,
        branch: Option<String>,
        head: Option<String>,
        developer: String,
        #[serde(rename = "canCreateBranch")]
        can_create_branch: bool,
        identity: Option<BranchIdentity>,
        #[serde(rename = "existingDirectory")]
        existing_directory: Option<String>,
        ambiguous: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        candidates: Vec<String>,
    },
    Created {
        directory: String,
        branch: Option<String>,
        #[serde(rename = "branchCreated")]
        branch_created: bool,
    },
    Snapshot {
        #[serde(rename = "projectPath")]
        project_path: String,
        exists: bool,
        directories: Vec<Directory>,
    },
    Resolved {
        path: String,
    },
}

/// Metadata for an ordinary file relative to the selected document directory.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentFile {
    pub path: String,
    pub size: u64,
    pub modified: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub folder: bool,
}

// Missing baselines must not silently become create requests; only an explicit JSON null does.
fn required_nullable_text<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(deserializer)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuleCatalog {
    pub active: Vec<String>,
    pub invalid: Vec<String>,
    pub known: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deferred: Vec<String>,
    pub complete: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RuleVerification {
    Missing,
    Stale,
    Pending,
    Verified,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RuleDecision {
    pub token: String,
    pub library: String,
    pub fingerprint: String,
    pub document: String,
    pub add: Vec<String>,
    pub remove: Vec<String>,
    pub review: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum RuleChange {
    Display {
        revision: String,
        library: String,
    },
    Confirm {
        codes: Vec<String>,
        catalog: RuleCatalog,
        revision: String,
    },
    Read,
    Parse {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display: Option<Box<crate::rule_display::Display>>,
        fingerprint: Option<String>,
        pending: Option<RuleDecision>,
        codes: Vec<String>,
        catalog: RuleCatalog,
        revision: String,
    },
    Add {
        revision: String,
        codes: Vec<String>,
        catalog: RuleCatalog,
    },
    Remove {
        revision: String,
        codes: Vec<String>,
        catalog: RuleCatalog,
    },
    Clean {
        revision: String,
        codes: Vec<String>,
        catalog: RuleCatalog,
    },
}

/// Closed set of local, single-entry actions. File updates require the observed baseline.
#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum EntryChange {
    CreateFile,
    CreateFolder,
    RenameFile { name: String, expected: String },
    RenameFolder { name: String },
    DeleteFile { expected: String },
    DeleteFolder,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum SolutionAction {
    Coding {
        head: String,
        roots: Vec<String>,
        paths: Vec<String>,
    },
    Baseline,
    Files {
        head: String,
        roots: Vec<String>,
    },
    Source {
        head: String,
        roots: Vec<String>,
        source: String,
    },
    Adopt {
        version: String,
        text: String,
    },
}
