//! Bounded blocking lane for the private, authenticated job API.
use super::{Arc, IntoResponse, Json, Response, Runtime, State, StatusCode, error};
use dev_doc_core::jobs::agents as d;
use dev_doc_protocol::{agents as w, http::ErrorCode};
use std::{path::PathBuf, sync::Mutex};
use tokio::sync::Semaphore;

pub(super) struct Service {
    store: Arc<Mutex<d::Store>>,
    capacity: Arc<Semaphore>,
}
impl Service {
    const MAX_PENDING: usize = 32;

    pub(super) async fn open(path: PathBuf, instance: String) -> std::io::Result<Self> {
        let store = tokio::task::spawn_blocking(move || d::Store::open(&path, instance))
            .await?
            .map_err(std::io::Error::other)?;
        Ok(Self {
            store: Arc::new(Mutex::new(store)),
            capacity: Arc::new(Semaphore::new(Self::MAX_PENDING)),
        })
    }
}
pub(super) async fn handle(
    State(state): State<Arc<Runtime>>,
    body: Result<Json<w::Request>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(req)) = body else {
        return error(StatusCode::BAD_REQUEST, ErrorCode::AgentInvalid);
    };
    let service = &state.jobs;
    let Ok(permit) = service.capacity.clone().try_acquire_owned() else {
        return error(StatusCode::TOO_MANY_REQUESTS, ErrorCode::AgentBusy);
    };
    let store = service.store.clone();
    // The blocking operation owns admission through commit even on HTTP disconnect.
    let result = tokio::task::spawn_blocking(move || {
        let _guard = permit;
        let mut owned = store.lock().map_err(|_| d::Error::Busy)?;
        owned.execute(&req.scope, command(req.command))
    })
    .await;
    match result {
        Ok(Ok(reply)) => Json(response(reply)).into_response(),
        Ok(Err(failure)) => super::errors::agent(failure),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, ErrorCode::AgentStorage),
    }
}
fn location(v: w::FlowTarget) -> d::FlowTarget {
    d::FlowTarget {
        id: v.id,
        workspace: v.workspace,
        project: v.project,
        directory: v.directory,
        path: v.path,
    }
}
fn command(value: w::Command) -> d::Command {
    use d::{Action, Command as C, Finish};
    use w::Command::*;
    match value {
        TraceCase {
            id,
            workspace,
            project,
            directory,
            promote,
        } => C::TraceCase {
            id,
            workspace,
            project,
            directory,
            promote,
        },
        Delivery {
            location: v,
            change,
        } => C::Delivery {
            location: location(v),
            change,
        },
        Overview {
            id,
            workspace,
            project,
            after,
        } => C::Overview {
            id,
            workspace,
            project,
            after,
        },
        Coding { target, change } => C::Coding { target, change },
        TaskPlan {
            target,
            version,
            change,
        } => C::TaskPlan {
            target,
            version,
            change,
        },
        Solution { target, review } => C::Solution { target, review },
        Create {
            key,
            flow,
            recipe,
            session,
            inputs,
            reduce,
            runs,
        } => C::Create {
            key,
            flow: flow.map(location),
            plan: d::Plan {
                recipe,
                session,
                inputs,
                reduce,
                max_runs: runs,
            },
        },
        Get { id, after } => C::Get { id, after },
        List { before } => C::List { before },
        Cancel { id, attempt, key } => C::Cancel { id, attempt, key },
        Retry { id, attempt, key } => C::Retry { id, attempt, key },
        Claim { token } => C::Claim { token },
        Renew { token } => C::Update {
            token,
            action: Action::Renew,
        },
        Report { token, seq, phase } => C::Update {
            token,
            action: Action::Report { seq, phase },
        },
        Release { token } => C::Update {
            token,
            action: Action::Release,
        },
        w::Command::Finish {
            token,
            clean,
            outcome,
        } => C::Update {
            token,
            action: Action::Finish {
                clean,
                outcome: match outcome {
                    w::Outcome::Artifact { data } => Finish::Artifact(data),
                    w::Outcome::Completed { candidate } => Finish::Success(candidate),
                    w::Outcome::Failed { code, transient } => Finish::Failure { code, transient },
                    w::Outcome::Cancelled {} => Finish::Cancelled,
                },
            },
        },
    }
}
fn snapshot(s: d::Snapshot) -> w::Snapshot {
    w::Snapshot {
        id: s.id,
        attempt: s.attempt,
        status: s.status.to_owned(),
        terminal: s.terminal,
        revision: s.revision,
        phase: s.phase,
        accepted: s.accepted,
        total: s.total,
        retryable: s.retryable,
        events: s
            .events
            .into_iter()
            .map(|e| w::Event {
                seq: e.seq,
                attempt: e.attempt,
                phase: e.phase,
                step: e.step,
            })
            .collect(),
        result: s.result,
        error: s.error,
    }
}
fn response(value: d::Reply) -> w::Response {
    match value {
        d::Reply::TraceCase {
            directory,
            environment,
            branch,
            head,
            destination,
            path,
            eligible,
        } => w::Response::TraceCase {
            directory,
            environment,
            branch,
            head,
            destination,
            path,
            eligible,
        },
        d::Reply::Delivery { data } => w::Response::Delivery { data },
        d::Reply::Overview { rows, next } => w::Response::Overview {
            next,
            rows: rows
                .into_iter()
                .map(|r| w::OverviewRow {
                    job: r.job,
                    directory: r.directory,
                    path: r.path,
                    stage: r.stage,
                    reason: r.reason,
                    done: r.done,
                    total: r.total,
                    updated: r.updated,
                    version: r.version,
                })
                .collect(),
        },
        d::Reply::Coding { job, data } => w::Response::Coding {
            job: job.map(snapshot),
            data,
        },
        d::Reply::TaskPlan {
            job,
            candidate,
            approved,
            record,
            revision,
            confirmed,
            history,
        } => w::Response::TaskPlan {
            job: job.map(snapshot),
            candidate,
            approved,
            record,
            revision,
            confirmed,
            history,
        },
        d::Reply::Solution {
            job,
            candidate,
            intent,
        } => w::Response::Solution {
            job: job.map(snapshot),
            candidate,
            intent,
        },
        d::Reply::Snapshot(job) => w::Response::Snapshot { job: snapshot(job) },
        d::Reply::List(items, cursor) => w::Response::List {
            items: items.into_iter().map(snapshot).collect(),
            cursor,
        },
        d::Reply::Claim(grant) => w::Response::Claim {
            grant: grant.map(|g| w::Grant {
                id: g.id,
                attempt: g.attempt,
                step: g.step,
                recipe: g.recipe,
                session: g.session,
                inputs: g.inputs,
                reducing: g.reducing,
                deadline: g.deadline,
            }),
        },
        d::Reply::Ack { stop } => w::Response::Ack { stop },
    }
}
