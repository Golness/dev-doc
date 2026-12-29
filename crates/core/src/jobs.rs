//! The single authority for task state and legal state transitions.

pub mod agents;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Queued,
    Running,
    Cancelling,
    Succeeded,
    Failed,
    Interrupted,
}

impl JobStatus {
    pub(crate) const fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Interrupted)
    }
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Cancelling => "cancelling",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
    pub(crate) fn parse(value: &str) -> Option<Self> {
        [
            Self::Queued,
            Self::Running,
            Self::Cancelling,
            Self::Succeeded,
            Self::Failed,
            Self::Interrupted,
        ]
        .into_iter()
        .find(|state| state.as_str() == value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportPhase {
    Queued,
    Checking,
    Uploading,
    Verifying,
    Indexing,
    Ready,
    Failed,
    Interrupted,
}
impl ImportPhase {
    /// Stable phase name for persisted events and the runtime receipt.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Checking => "checking",
            Self::Uploading => "uploading",
            Self::Verifying => "verifying",
            Self::Indexing => "indexing",
            Self::Ready => "ready",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
    pub(crate) fn parse(value: &str) -> Option<Self> {
        [
            Self::Queued,
            Self::Checking,
            Self::Uploading,
            Self::Verifying,
            Self::Indexing,
            Self::Ready,
            Self::Failed,
            Self::Interrupted,
        ]
        .into_iter()
        .find(|state| state.as_str() == value)
    }
}

/// Reject corrupt persisted combinations before they enter a domain snapshot.
pub(crate) fn valid_import_state(state: JobStatus, phase: ImportPhase) -> bool {
    use ImportPhase as P;
    use JobStatus as S;
    matches!(
        (state, phase),
        (S::Queued, P::Queued)
            | (
                S::Running,
                P::Checking | P::Uploading | P::Verifying | P::Indexing
            )
            | (S::Succeeded, P::Ready)
            | (S::Failed, P::Failed)
            | (S::Interrupted, P::Interrupted | P::Queued)
    )
}

/// Repeated active progress is idempotent; terminal receipts require a new attempt to retry.
pub(crate) fn import_transition(
    old: JobStatus,
    previous: ImportPhase,
    next: JobStatus,
    phase: ImportPhase,
) -> bool {
    use ImportPhase as P;
    use JobStatus as S;
    if !valid_import_state(old, previous) || old.is_terminal() {
        return false;
    }
    if matches!(
        (next, phase),
        (S::Failed, P::Failed) | (S::Interrupted, P::Interrupted)
    ) {
        return true;
    }
    if matches!(
        (old, previous, next, phase),
        (S::Queued, P::Queued, S::Interrupted, P::Queued)
    ) {
        return true;
    }
    matches!(
        (old, previous, next, phase),
        (S::Queued, P::Queued, S::Running, P::Checking)
            | (S::Running, P::Checking, S::Running, P::Uploading)
            | (S::Running, P::Uploading, S::Running, P::Verifying)
            | (S::Running, P::Verifying, S::Running, P::Indexing)
            | (S::Running, P::Indexing, S::Succeeded, P::Ready)
    ) || (old == S::Running
        && next == S::Running
        && previous == phase
        && matches!(
            phase,
            P::Checking | P::Uploading | P::Verifying | P::Indexing
        ))
}
