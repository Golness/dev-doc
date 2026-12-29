//! Translate domain failures only at the HTTP boundary. Never serialize a source error.
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use dev_doc_core::{jobs::agents, openviking::Failure, workspace::WorkspaceError};
use dev_doc_protocol::http::{self as wire, ErrorCode};

pub(super) fn error(status: StatusCode, code: ErrorCode) -> Response {
    (status, Json(wire::Error { error: code })).into_response()
}

pub(super) fn workspace(failure: WorkspaceError) -> Response {
    match failure {
        WorkspaceError::ImageSaveUnconfirmed => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::ImageSaveUnconfirmed,
        ),
        WorkspaceError::ImageInvalid => error(StatusCode::BAD_REQUEST, ErrorCode::ImageInvalid),
        WorkspaceError::ImageTooLarge => {
            error(StatusCode::PAYLOAD_TOO_LARGE, ErrorCode::ImageTooLarge)
        }
        WorkspaceError::ImageConflict => error(StatusCode::CONFLICT, ErrorCode::ImageConflict),
        WorkspaceError::FileRecoveryRequired => {
            error(StatusCode::CONFLICT, ErrorCode::FileRecoveryRequired)
        }
        WorkspaceError::Cancelled => {
            error(StatusCode::REQUEST_TIMEOUT, ErrorCode::OperationCancelled)
        }
        WorkspaceError::FileBudgetExceeded => {
            error(StatusCode::PAYLOAD_TOO_LARGE, ErrorCode::FileBudgetExceeded)
        }
        WorkspaceError::Io(ref cause) if cause.kind() == std::io::ErrorKind::NotFound => {
            error(StatusCode::NOT_FOUND, ErrorCode::FileNotFound)
        }
        WorkspaceError::FileTooLarge => {
            error(StatusCode::PAYLOAD_TOO_LARGE, ErrorCode::FileTooLarge)
        }
        WorkspaceError::UnsupportedFile => error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ErrorCode::UnsupportedFile,
        ),
        WorkspaceError::FileSaveUnconfirmed => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::FileSaveUnconfirmed,
        ),
        WorkspaceError::InvalidRuleFile => error(StatusCode::CONFLICT, ErrorCode::InvalidRuleFile),
        WorkspaceError::FileChanged => error(StatusCode::CONFLICT, ErrorCode::FileChanged),
        WorkspaceError::DirectoryExists => error(StatusCode::CONFLICT, ErrorCode::DirectoryExists),
        WorkspaceError::GitUnavailable => {
            error(StatusCode::SERVICE_UNAVAILABLE, ErrorCode::GitUnavailable)
        }
        WorkspaceError::GitFailed => error(StatusCode::BAD_GATEWAY, ErrorCode::GitFailed),
        WorkspaceError::GitTimeout => error(StatusCode::GATEWAY_TIMEOUT, ErrorCode::GitTimeout),
        WorkspaceError::GitChanged => error(StatusCode::CONFLICT, ErrorCode::GitChanged),
        WorkspaceError::BranchExists => error(StatusCode::CONFLICT, ErrorCode::BranchExists),
        WorkspaceError::GitBranchUnavailable => {
            error(StatusCode::CONFLICT, ErrorCode::BranchUnavailable)
        }
        WorkspaceError::PartialBranch => error(
            StatusCode::CONFLICT,
            ErrorCode::DirectoryFailedBranchCreated,
        ),
        WorkspaceError::InvalidPath => error(StatusCode::BAD_REQUEST, ErrorCode::InvalidPath),
        WorkspaceError::OutsideWorkspace => {
            error(StatusCode::FORBIDDEN, ErrorCode::PathOutsideWorkspace)
        }
        WorkspaceError::NotFound => error(StatusCode::NOT_FOUND, ErrorCode::DirectoryNotFound),
        WorkspaceError::BudgetExceeded => error(
            StatusCode::PAYLOAD_TOO_LARGE,
            ErrorCode::DirectoryBudgetExceeded,
        ),
        WorkspaceError::Io(_) | WorkspaceError::IoOperation { .. } | WorkspaceError::Storage(_) => {
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::WorkspaceOperationFailed,
            )
        }
    }
}

pub(super) fn agent(failure: agents::Error) -> Response {
    match failure {
        agents::Error::Invalid => error(StatusCode::BAD_REQUEST, ErrorCode::AgentInvalid),
        agents::Error::Missing => error(StatusCode::NOT_FOUND, ErrorCode::AgentMissing),
        agents::Error::Conflict => error(StatusCode::CONFLICT, ErrorCode::AgentConflict),
        agents::Error::Busy => error(StatusCode::TOO_MANY_REQUESTS, ErrorCode::AgentBusy),
        agents::Error::Storage(_) | agents::Error::Corrupt(_) | agents::Error::Clock => {
            error(StatusCode::INTERNAL_SERVER_ERROR, ErrorCode::AgentStorage)
        }
    }
}

pub(super) fn import_code(kind: Failure) -> ErrorCode {
    match kind {
        Failure::FileChanged => ErrorCode::FileChanged,
        Failure::FileTooLarge => ErrorCode::FileTooLarge,
        Failure::InvalidInput => ErrorCode::InvalidInput,
        Failure::Auth => ErrorCode::OvAuth,
        Failure::BranchDateRequired => ErrorCode::OvBranchDateRequired,
        Failure::Busy => ErrorCode::OvBusy,
        Failure::ConfigInvalid => ErrorCode::OvConfigInvalid,
        Failure::ConfigPathInvalid => ErrorCode::OvConfigPathInvalid,
        Failure::ConfigWriteFailed => ErrorCode::OvConfigWriteFailed,
        Failure::Conflict => ErrorCode::OvConflict,
        Failure::DestinationInvalid => ErrorCode::OvDestinationInvalid,
        Failure::EmbeddingDimensionMismatch => ErrorCode::OvEmbeddingDimensionMismatch,
        Failure::GeneralModelUnavailable => ErrorCode::OvGeneralModelUnavailable,
        Failure::IdentityMismatch => ErrorCode::OvIdentityMismatch,
        Failure::IndexFailed => ErrorCode::OvIndexFailed,
        Failure::Interrupted => ErrorCode::OvInterrupted,
        Failure::InvalidResponse => ErrorCode::OvInvalidResponse,
        Failure::InvalidState => ErrorCode::OvInvalidState,
        Failure::ModelConfigRequired => ErrorCode::OvModelConfigRequired,
        Failure::ModelHttpFailed => ErrorCode::OvModelHttpFailed,
        Failure::ModelNetworkFailed => ErrorCode::OvModelNetworkFailed,
        Failure::ModelResponseInvalid => ErrorCode::OvModelResponseInvalid,
        Failure::ModelResponseTooLarge => ErrorCode::OvModelResponseTooLarge,
        Failure::ModelTimeout => ErrorCode::OvModelTimeout,
        Failure::NotInstalled => ErrorCode::OvNotInstalled,
        Failure::NotReady => ErrorCode::OvNotReady,
        Failure::OriginalMismatch => ErrorCode::OvOriginalMismatch,
        Failure::PortInUse => ErrorCode::OvPortInUse,
        Failure::ProcessExited => ErrorCode::OvProcessExited,
        Failure::ProcessFailed => ErrorCode::OvProcessFailed,
        Failure::ProcessTimeout => ErrorCode::OvProcessTimeout,
        Failure::PythonNotFound => ErrorCode::OvPythonNotFound,
        Failure::PythonPathInvalid => ErrorCode::OvPythonPathInvalid,
        Failure::ReceiptFailed => ErrorCode::OvReceiptFailed,
        Failure::RemoteNotFile => ErrorCode::OvRemoteNotFile,
        Failure::RemoteStartForbidden => ErrorCode::OvRemoteStartForbidden,
        Failure::RemoveFailed => ErrorCode::OvRemoveFailed,
        Failure::ResponseTooLarge => ErrorCode::OvResponseTooLarge,
        Failure::StaleAttempt => ErrorCode::OvStaleAttempt,
        Failure::StartTimeout => ErrorCode::OvStartTimeout,
        Failure::StopFailed => ErrorCode::OvStopFailed,
        Failure::Storage => ErrorCode::OvStorage,
        Failure::TargetChanged => ErrorCode::OvTargetChanged,
        Failure::TaskFailed => ErrorCode::OvTaskFailed,
        Failure::Timeout => ErrorCode::OvTimeout,
        Failure::Unavailable => ErrorCode::OvUnavailable,
        Failure::Upstream => ErrorCode::OvUpstream,
        Failure::VersionInvalid => ErrorCode::OvVersionInvalid,
        Failure::GitChanged => ErrorCode::GitChanged,
        Failure::InvalidPath => ErrorCode::InvalidPath,
        Failure::SourceUnavailable => ErrorCode::OvSourceUnavailable,
    }
}

pub(super) fn import(kind: Failure) -> Response {
    let code = import_code(kind);
    let status = match code {
        ErrorCode::OvConfigInvalid
        | ErrorCode::OvDestinationInvalid
        | ErrorCode::InvalidInput
        | ErrorCode::InvalidPath => StatusCode::BAD_REQUEST,
        ErrorCode::FileChanged
        | ErrorCode::GitChanged
        | ErrorCode::OvTargetChanged
        | ErrorCode::OvConflict
        | ErrorCode::OvStaleAttempt
        | ErrorCode::OvRemoteNotFile
        | ErrorCode::OvRemoveFailed
        | ErrorCode::OvBranchDateRequired => StatusCode::CONFLICT,
        ErrorCode::OvBusy => StatusCode::TOO_MANY_REQUESTS,
        _ => StatusCode::BAD_GATEWAY,
    };
    error(status, code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinct_failures_preserve_status_and_public_code() {
        assert_eq!(
            workspace(WorkspaceError::FileChanged).status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            agent(agents::Error::Busy).status(),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(import(Failure::Timeout).status(), StatusCode::BAD_GATEWAY);
        assert_eq!(import_code(Failure::FileChanged), ErrorCode::FileChanged);
        assert_eq!(import_code(Failure::Timeout), ErrorCode::OvTimeout);
    }
}
