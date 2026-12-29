//! The shared job lease decides whether an investigation may publish its documents.
use super::{Error, Reply, Result, Transaction, check, hash, require};
use crate::{adapters::sqlite, trace::Diagnosis, workspace::WorkspaceLocation};
use serde::Deserialize;
use std::path::Path;

pub(super) const RECIPE: &str = "diagnosis.v1";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    id: String,
    workspace: String,
    input: Diagnosis,
}

pub(super) fn store(tx: &Transaction, job: &str, raw: &str, reference: &str) -> Result<String> {
    check(raw.len() <= 256 * 1024)?;
    let Receipt {
        id,
        workspace,
        input,
    } = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
    let scope: String = tx.query_row("SELECT scope FROM agent_jobs WHERE id=?", [job], |r| {
        r.get(0)
    })?;
    check(
        input.key == reference && hash(serde_json::to_vec(&("owner", &id, &workspace))?) == scope,
    )?;
    let location = resolve(tx, &id, &workspace, &input.project)?;
    let created = location
        .record_diagnosis(&input, &|| false)
        .map_err(|_| Error::Conflict)?;
    let target = location
        .trace_target(&created.directory)
        .map_err(|_| Error::Conflict)?
        .ok_or(Error::Conflict)?;
    let path = (input.repair.is_some() && !input.defer).then(|| target.demand());
    if let Some(name) = &path {
        let key = location
            .requirement_key(&id, &created.directory, name)
            .map_err(|_| Error::Conflict)?;
        sqlite::track_flow(tx, &key)?;
    }
    Ok(serde_json::json!({"directory":created.directory, "path":path}).to_string())
}

fn resolve(
    tx: &Transaction,
    id: &str,
    workspace: &str,
    expected: &str,
) -> Result<WorkspaceLocation> {
    let database = Path::new(tx.path().ok_or(Error::Invalid)?);
    let root = crate::adapters::filesystem::workspace_root(Path::new(workspace))
        .map_err(|_| Error::Conflict)?;
    let project = sqlite::Settings::project(tx, id, &root).map_err(|_| Error::Conflict)?;
    require(project == expected)?;
    WorkspaceLocation::new(root, project)
        .and_then(|item| item.with_profile(database, id))
        .map_err(|_| Error::Conflict)
}

pub(super) fn case(
    tx: &Transaction,
    scope: &str,
    id: &str,
    workspace: &str,
    project: &str,
    directory: String,
    promote: bool,
) -> Result<Reply> {
    check(hash(serde_json::to_vec(&("owner", id, workspace))?) == scope)?;
    let root = resolve(tx, id, workspace, project)?;
    let target = root
        .inspect_trace(&directory, promote)
        .map_err(|_| Error::Conflict)?;
    if promote {
        let key = root
            .requirement_key(id, &directory, &target.demand())
            .map_err(|_| Error::Conflict)?;
        sqlite::track_flow(tx, &key)?;
    }
    let (environment, branch, head) = target.baseline();
    Ok(Reply::TraceCase {
        directory,
        environment: environment.to_owned(),
        branch: branch.to_owned(),
        head: head.to_owned(),
        destination: target.destination(),
        path: target.has_requirement().then(|| target.demand()),
        eligible: target.eligible(),
    })
}
