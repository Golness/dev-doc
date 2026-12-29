//! Worker process entry point: HTTP, IPC, task supervision and lifecycle.

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use dev_doc_protocol::http::ErrorCode;
use errors::error;
mod errors;
use dev_doc_protocol::{
    VERSION,
    control::{HostControl, INSTANCE_BYTES, SECRET_BYTES, WorkerControl},
    framing::{read_frame, write_frame},
    http as wire,
};
use std::{io, path::PathBuf, sync::Arc};
use subtle::ConstantTimeEq;

mod agents;
mod http;
mod ipc;
mod openviking;
mod storage;
mod tasks;

const START_FRAME_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = tokio::io::stdin();
    let start =
        tokio::time::timeout(START_FRAME_TIMEOUT, read_frame::<HostControl>(&mut input)).await??;
    let HostControl::Start {
        version,
        instance,
        secret,
        database,
        open_viking_worker,
    } = start
    else {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "expected start frame").into());
    };
    if version != VERSION
        || !open_viking_worker.is_valid()
        || !hex(&instance, INSTANCE_BYTES * 2)
        || !hex(&secret, SECRET_BYTES * 2)
        || !PathBuf::from(&database).is_absolute()
    {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid start frame").into());
    }
    let (storage, thread, initialized) = storage::start(PathBuf::from(&database));
    // Join storage on startup and transport failures as well as normal shutdown.
    let result = async move {
        initialized
            .await
            .map_err(io::Error::other)?
            .map_err(io::Error::other)?;
        let openviking = openviking::Service::new(PathBuf::from(&database), open_viking_worker)
            .await
            .map_err(|cause| {
                openviking::diagnose("startup", &cause);
                io::Error::other(cause)
            })?;
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let jobs = agents::Service::open(PathBuf::from(&database), instance.clone()).await?;
        let state = Arc::new(Runtime {
            jobs,
            openviking,
            instance: instance.clone(),
            authorization: format!("Bearer {secret}"),
            storage,
            cancellations: storage::cancellation::Cancellations::default(),
        });
        let app = Router::new()
            .route(
                wire::JOBS_PATH,
                post(agents::handle).layer(DefaultBodyLimit::max(wire::AGENT_BODY_BYTES)),
            )
            .route(wire::READY_PATH, get(ready))
            .route(wire::WORKSPACE_PATH, post(workspace))
            .route(wire::CANCEL_PATH, post(cancel))
            .route(wire::OPENVIKING_PATH, post(openviking_request))
            .fallback(|| async { error(StatusCode::NOT_FOUND, ErrorCode::NotFound) })
            .layer(DefaultBodyLimit::max(wire::MAX_BODY_BYTES))
            .layer(middleware::from_fn_with_state(state.clone(), authenticate))
            .with_state(state.clone());
        write_frame(
            &mut tokio::io::stdout(),
            &WorkerControl::Ready {
                version: VERSION,
                instance,
                port,
                bundle_version: env!("CARGO_PKG_VERSION").to_owned(),
            },
        )
        .await?;
        let closing = state.clone();
        let shutdown = async move {
            // EOF also shuts down the Worker after a Host crash.
            let _ = read_frame::<HostControl>(&mut input).await;
            if let Err(cause) = closing.openviking.close().await {
                openviking::diagnose("shutdown", &cause);
            }
            closing.storage.stop();
        };
        let serving = axum::serve(listener, app)
            .with_graceful_shutdown(shutdown)
            .await;
        let stopped = state.openviking.close().await;
        state.storage.stop();
        stopped.map_err(io::Error::other)?;
        serving?;
        Ok::<(), io::Error>(())
    }
    .await;
    let drained = tokio::task::spawn_blocking(move || {
        thread
            .join()
            .map_err(|_| io::Error::other("storage thread failed"))
    })
    .await?;
    result?;
    drained??;
    Ok(())
}

struct Runtime {
    jobs: agents::Service,
    openviking: Arc<openviking::Service>,
    instance: String,
    authorization: String,
    storage: storage::Queues,
    cancellations: storage::cancellation::Cancellations,
}

fn hex(value: &str, size: usize) -> bool {
    value.len() == size && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

async fn authenticate(State(state): State<Arc<Runtime>>, request: Request, next: Next) -> Response {
    if !request
        .headers()
        .get(header::AUTHORIZATION)
        .is_some_and(|value| bool::from(value.as_bytes().ct_eq(state.authorization.as_bytes())))
    {
        return error(StatusCode::UNAUTHORIZED, ErrorCode::WorkerUnauthorized);
    }
    next.run(request).await
}

async fn ready(State(state): State<Arc<Runtime>>) -> Json<wire::Ready> {
    Json(wire::Ready {
        version: VERSION,
        instance: state.instance.clone(),
        bundle_version: env!("CARGO_PKG_VERSION").to_owned(),
    })
}

fn request_identity(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(wire::REQUEST_ID_HEADER)?
        .to_str()
        .ok()
        .filter(|id| hex(id, wire::REQUEST_ID_BYTES * 2))
}

async fn cancel(State(state): State<Arc<Runtime>>, headers: HeaderMap) -> Response {
    let Some(id) = request_identity(&headers) else {
        return error(StatusCode::BAD_REQUEST, ErrorCode::InvalidInput);
    };
    if !state.cancellations.cancel(id) {
        return error(StatusCode::TOO_MANY_REQUESTS, ErrorCode::WorkerBusy);
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn workspace(
    State(state): State<Arc<Runtime>>,
    headers: HeaderMap,
    input: Result<Json<wire::WorkspaceCommand>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Ok(Json(command)) = input else {
        return error(StatusCode::BAD_REQUEST, ErrorCode::InvalidInput);
    };
    let (id, workspace, operation) = match command {
        wire::WorkspaceCommand::ReplaceRequirement {
            id,
            workspace,
            directory,
            branch,
            expected_project_path,
            expected_revision,
            serial,
            body,
            comments,
            attachments,
            raw,
        } => (
            id,
            workspace,
            storage::Operation::ReplaceRequirement {
                directory,
                branch,
                expected_project_path,
                update: Box::new(dev_doc_core::documents::RequirementUpdate {
                    expected_revision,
                    serial,
                    body,
                    comments,
                    attachments,
                    raw,
                }),
            },
        ),
        wire::WorkspaceCommand::PutRequirement {
            id,
            workspace,
            directory,
            branch,
            expected_project_path,
            part,
            base64,
        } => (
            id,
            workspace,
            storage::Operation::PutRequirement {
                directory,
                branch,
                expected_project_path,
                part,
                base64,
            },
        ),
        wire::WorkspaceCommand::PutImage {
            id,
            workspace,
            directory,
            path,
            expected_project_path,
            base64,
        } => (
            id,
            workspace,
            storage::Operation::PutImage {
                directory,
                path,
                expected_project_path,
                base64,
            },
        ),
        wire::WorkspaceCommand::ReadImage {
            id,
            workspace,
            directory,
            path,
            expected_project_path,
            source,
        } => (
            id,
            workspace,
            storage::Operation::ReadImage {
                directory,
                path,
                expected_project_path,
                source,
            },
        ),
        wire::WorkspaceCommand::Solution {
            id,
            workspace,
            directory,
            path,
            expected_project_path,
            action,
        } => {
            use dev_doc_core::solution::Inspection as D;
            use wire::SolutionAction as W;
            let action = match action {
                W::Baseline => D::Baseline,
                W::Coding { head, roots, paths } => D::Coding { head, roots, paths },
                W::Files { head, roots } => D::Files { head, roots },
                W::Source {
                    head,
                    roots,
                    source,
                } => D::Source {
                    head,
                    roots,
                    source,
                },
                W::Adopt { version, text } => D::Adopt { version, text },
            };
            (
                id,
                workspace,
                storage::Operation::Solution {
                    directory,
                    path,
                    project: expected_project_path,
                    action,
                },
            )
        }
        wire::WorkspaceCommand::ApplicableRules {
            id,
            workspace,
            directory,
            path,
            expected_project_path,
            change,
        } => (
            id,
            workspace,
            storage::Operation::Rules {
                directory,
                path,
                expected_project_path,
                change,
            },
        ),
        wire::WorkspaceCommand::ChangeEntry {
            id,
            workspace,
            directory,
            path,
            expected_project_path,
            change,
        } => {
            use dev_doc_core::documents::EntryChange as Edit;
            use wire::EntryChange as Input;
            let change = match change {
                Input::CreateFile => Edit::CreateFile,
                Input::CreateFolder => Edit::CreateFolder,
                Input::RenameFile { name, expected } => Edit::RenameFile { name, expected },
                Input::RenameFolder { name } => Edit::RenameFolder { name },
                Input::DeleteFile { expected } => Edit::DeleteFile { expected },
                Input::DeleteFolder => Edit::DeleteFolder,
            };
            (
                id,
                workspace,
                storage::Operation::ChangeEntry {
                    directory,
                    path,
                    expected_project_path,
                    change,
                },
            )
        }
        wire::WorkspaceCommand::ListFiles {
            id,
            workspace,
            directory,
        } => (id, workspace, storage::Operation::ListFiles(directory)),
        wire::WorkspaceCommand::ReadFile {
            id,
            workspace,
            directory,
            path,
            expected_project_path,
        } => (
            id,
            workspace,
            storage::Operation::ReadFile {
                directory,
                path,
                expected_project_path,
            },
        ),
        wire::WorkspaceCommand::WriteFile {
            id,
            workspace,
            directory,
            path,
            text,
            expected_text,
            expected_branch,
            expected_project_path,
        } => (
            id,
            workspace,
            storage::Operation::WriteFile {
                directory,
                path,
                text,
                expected_text,
                expected_branch,
                expected_project_path,
            },
        ),
        wire::WorkspaceCommand::CreationContext { id, workspace } => {
            (id, workspace, storage::Operation::CreationContext)
        }
        wire::WorkspaceCommand::SkillSettings {
            id,
            workspace,
            name,
            update,
        } => (
            id,
            workspace,
            storage::Operation::SkillSettings {
                name,
                update: update.map(|u| (u.expected, u.document)),
            },
        ),
        wire::WorkspaceCommand::InspectSource {
            id,
            workspace,
            head,
            source,
        } => (
            id,
            workspace,
            storage::Operation::InspectSource { head, source },
        ),
        wire::WorkspaceCommand::CreateDirectory {
            id,
            workspace,
            input,
        } => (
            id,
            workspace,
            storage::Operation::Create(dev_doc_core::creation::CreateDirectory {
                developer: input.developer,
                date: input.date,
                title: input.title,
                create_branch: input.create_branch,
                branch_kind: match input.branch_kind {
                    wire::BranchKind::Feature => dev_doc_core::branch::BranchKind::Feature,
                    wire::BranchKind::Hotfix => dev_doc_core::branch::BranchKind::Hotfix,
                },
                expected_branch: input.expected_branch,
                expected_head: input.expected_head,
                expected_project_path: input.expected_project_path,
            }),
        ),
        wire::WorkspaceCommand::Inspect { id, workspace } => {
            (id, workspace, storage::Operation::Inspect)
        }
        wire::WorkspaceCommand::SetProjectPath {
            id,
            workspace,
            project_path,
        } => (id, workspace, storage::Operation::Set(project_path)),
        wire::WorkspaceCommand::ResolveDirectory {
            id,
            workspace,
            directory,
        } => (id, workspace, storage::Operation::Resolve(directory)),
    };
    if id.is_empty()
        || id.len() > wire::MAX_WORKSPACE_ID_BYTES
        || workspace.len() > wire::MAX_WORKSPACE_PATH_BYTES
    {
        return error(StatusCode::BAD_REQUEST, ErrorCode::InvalidInput);
    }
    let Some(request_id) = request_identity(&headers) else {
        return error(StatusCode::BAD_REQUEST, ErrorCode::InvalidInput);
    };
    let Some(cancelled) = state.cancellations.admit(request_id) else {
        return error(StatusCode::TOO_MANY_REQUESTS, ErrorCode::WorkerBusy);
    };
    let (reply, received) = tokio::sync::oneshot::channel();
    if state
        .storage
        .try_send(storage::Request {
            id,
            workspace: workspace.into(),
            operation,
            cancelled,
            queued: std::time::Instant::now(),
            reply,
        })
        .is_err()
    {
        state.cancellations.finish(request_id);
        return error(StatusCode::TOO_MANY_REQUESTS, ErrorCode::WorkerBusy);
    }
    let result = received.await;
    state.cancellations.finish(request_id);
    match result {
        Ok(Ok(storage::Value::SkillSettings(state))) => Json(wire::WorkspaceReply::SkillSettings {
            revision: state.revision,
            document: state.document,
            conflict: state.conflict,
        })
        .into_response(),
        Ok(Ok(storage::Value::RequirementStored(source))) => {
            Json(wire::WorkspaceReply::RequirementStored { source }).into_response()
        }
        Ok(Ok(storage::Value::ImageStored(source))) => {
            Json(wire::WorkspaceReply::ImageStored { source }).into_response()
        }
        Ok(Ok(storage::Value::Image(base64, content_type))) => Json(wire::WorkspaceReply::Image {
            base64,
            content_type,
        })
        .into_response(),
        Ok(Ok(storage::Value::EntryChanged(path))) => {
            Json(wire::WorkspaceReply::EntryChanged { path }).into_response()
        }
        Ok(Ok(storage::Value::Files(files))) => Json(wire::WorkspaceReply::Files {
            files: files
                .into_iter()
                .map(|file| wire::DocumentFile {
                    path: file.path,
                    size: file.size,
                    modified: file.modified,
                    folder: file.folder,
                })
                .collect(),
        })
        .into_response(),
        Ok(Ok(storage::Value::Rules(result))) => Json(*result).into_response(),
        Ok(Ok(storage::Value::File(text))) => {
            Json(wire::WorkspaceReply::File { text }).into_response()
        }
        Ok(Ok(storage::Value::Context(context))) => Json(wire::WorkspaceReply::Context {
            snapshot: Box::new(snapshot_reply(context.snapshot)),
            repository: context.repository,
            branch: context.branch,
            head: context.head,
            developer: context.developer,
            can_create_branch: context.can_create_branch,
            identity: context.identity.map(|item| wire::BranchIdentity {
                branch_kind: item.branch_kind.map(|kind| match kind {
                    dev_doc_core::branch::BranchKind::Feature => wire::BranchKind::Feature,
                    dev_doc_core::branch::BranchKind::Hotfix => wire::BranchKind::Hotfix,
                }),
                developer: item.developer,
                date: item.date,
                title: item.title,
            }),
            existing_directory: context.existing_directory,
            ambiguous: context.ambiguous,
            candidates: if context.ambiguous {
                context.candidates
            } else {
                Vec::new()
            },
        })
        .into_response(),
        Ok(Ok(storage::Value::Created(created))) => Json(wire::WorkspaceReply::Created {
            directory: created.directory,
            branch: created.branch,
            branch_created: created.branch_created,
        })
        .into_response(),
        Ok(Ok(storage::Value::Snapshot(snapshot))) => Json(wire::WorkspaceReply::Snapshot {
            project_path: snapshot.project_path,
            exists: snapshot.exists,
            directories: snapshot
                .directories
                .into_iter()
                .map(|item| wire::Directory {
                    name: item.name,
                    path: item.path,
                })
                .collect(),
        })
        .into_response(),
        Ok(Ok(storage::Value::Resolved(path))) => Json(wire::WorkspaceReply::Resolved {
            path: path.to_string_lossy().into_owned(),
        })
        .into_response(),
        Ok(Err(failure)) => errors::workspace(failure),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, ErrorCode::WorkerClosed),
    }
}

fn snapshot_reply(snapshot: dev_doc_core::workspace::WorkspaceSnapshot) -> wire::WorkspaceReply {
    wire::WorkspaceReply::Snapshot {
        project_path: snapshot.project_path,
        exists: snapshot.exists,
        directories: snapshot
            .directories
            .into_iter()
            .map(|item| wire::Directory {
                name: item.name,
                path: item.path,
            })
            .collect(),
    }
}

async fn openviking_request(
    State(state): State<Arc<Runtime>>,
    input: Result<
        Json<dev_doc_protocol::openviking::Command>,
        axum::extract::rejection::JsonRejection,
    >,
) -> Response {
    let Ok(Json(command)) = input else {
        return error(StatusCode::BAD_REQUEST, ErrorCode::InvalidInput);
    };
    match state.openviking.execute(command).await {
        Ok(value) => Json(value).into_response(),
        Err(failure) => {
            openviking::diagnose("request", &failure);
            errors::import(failure.kind())
        }
    }
}
