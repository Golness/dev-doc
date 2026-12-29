//! Request-scoped reads: dropping the HTTP future drops all buffered upstream requests.
use super::{Connection, Failure, Method, Result, Service, fail};
use dev_doc_core::openviking::standards::{
    self, Snapshot,
    project::{self, Problem},
};
use dev_doc_protocol::openviking::{
    MAX_STANDARDS_BYTES, ProjectLookup, RuleScene, RuleStage, StandardFile, StandardsReply,
};
use futures_util::{StreamExt, TryStreamExt, stream};
use serde_json::Value;
use std::collections::BTreeMap;

impl Service {
    async fn standard_text(&self, connection: &Connection, uri: &str) -> Result<String> {
        let (status, bytes) = self
            .send(
                connection,
                Method::GET,
                "/api/v1/content/read",
                &[("uri", uri), ("raw", "true")],
                None,
                self.limits.read_ms,
            )
            .await?;
        if status == 404 {
            return Err(fail(Failure::SourceUnavailable));
        }
        if status != 200 {
            return Err(fail(Failure::Upstream));
        }
        let mut envelope: Value = serde_json::from_slice(&bytes)
            .map_err(|err| Failure::InvalidResponse.with_source("standards content", err))?;
        if envelope["status"] != "ok" {
            return Err(fail(Failure::Upstream));
        }
        match envelope["result"].take() {
            Value::String(text) => Ok(text),
            Value::Object(mut result) => {
                match result.remove("content").or_else(|| result.remove("text")) {
                    Some(Value::String(text)) => Ok(text),
                    _ => Err(fail(Failure::InvalidResponse)),
                }
            }
            _ => Err(fail(Failure::InvalidResponse)),
        }
    }
}

pub(super) struct Topics {
    pub stage: RuleStage,
    pub paths: Vec<String>,
    pub codes: Vec<String>,
    pub projects: Vec<String>,
    pub resolve: bool,
}

fn selected(stages: project::Stages, stage: RuleStage) -> project::Stage {
    match stage {
        RuleStage::Design => stages.design,
        RuleStage::Coding => stages.coding,
        RuleStage::Review => stages.review,
    }
}

fn lookup(
    stage: RuleStage,
    result: std::result::Result<(String, project::Record), Problem>,
    inactive: bool,
) -> ProjectLookup {
    match result {
        Ok(_) if inactive => ProjectLookup::Inactive,
        Ok((id, row)) => {
            let data = selected(row.stages, stage);
            ProjectLookup::Ready {
                id,
                version: row.version,
                scopes: row.scopes,
                required: row.required,
                eligible: data.eligible,
                scenes: data
                    .scenes
                    .into_iter()
                    .map(|item| RuleScene {
                        ids: item.ids,
                        when: item.when,
                    })
                    .collect(),
                read_also: row.read_also,
            }
        }
        Err(Problem::Missing) => ProjectLookup::Missing,
        Err(Problem::Unsupported) => ProjectLookup::Unsupported,
        Err(Problem::Ambiguous) => ProjectLookup::Ambiguous,
        Err(Problem::Unregistered) => ProjectLookup::Unregistered,
        Err(Problem::Invalid) => ProjectLookup::Invalid,
    }
}

#[derive(Default)]
pub(super) struct Cache {
    key: String,
    map: String,
    chunks: BTreeMap<String, String>,
    bytes: usize,
}

impl Service {
    pub(super) async fn publication(&self, connection: &Connection) -> Result<Snapshot> {
        Snapshot::parse(&self.standard_text(connection, standards::STATE_URI).await?)
    }

    async fn mapping(
        &self,
        connection: &Connection,
        snapshot: &Snapshot,
    ) -> Result<(String, String)> {
        let identity = serde_json::to_vec(connection)
            .map_err(|err| Failure::InvalidResponse.with_source("connection encoding", err))?;
        let key = format!(
            "{}:{}",
            dev_doc_core::openviking::digest(identity),
            snapshot.revision()
        );
        {
            let cache = self.topics.lock().await;
            if cache.key == key {
                return Ok((key, cache.map.clone()));
            }
        }
        let map = self.standard_text(connection, standards::MAP_URI).await?;
        snapshot.chunks(&map)?;
        *self.topics.lock().await = Cache {
            key: key.clone(),
            map: map.clone(),
            ..Cache::default()
        };
        Ok((key, map))
    }

    pub(super) async fn find_standards(
        &self,
        connection: &Connection,
        query: &str,
        entries: &[String],
        stage: RuleStage,
    ) -> Result<Value> {
        if query.trim().is_empty() || query.len() > 1024 {
            return Err(fail(Failure::InvalidResponse));
        }
        let snapshot = self.publication(connection).await?;
        let (_, map) = self.mapping(connection, &snapshot).await?;
        let mapping: Value =
            serde_json::from_str(&map).map_err(|_| fail(Failure::InvalidResponse))?;
        let name = entries
            .first()
            .and_then(|v| v.strip_prefix("projects/"))
            .ok_or_else(|| fail(Failure::InvalidResponse))?;
        let (_, row) = project::resolve(&mapping, &[name.to_owned()])
            .map_err(|_| fail(Failure::InvalidResponse))?;
        if entries != row.scopes {
            return Err(fail(Failure::InvalidResponse));
        }
        let mut paths = BTreeMap::new();
        for id in selected(row.stages, stage).eligible {
            let uri = mapping["verification"]["items"][&id]["uri"]
                .as_str()
                .ok_or_else(|| fail(Failure::InvalidResponse))?;
            paths.insert(uri, id);
        }
        let targets: Vec<_> = entries
            .iter()
            .map(|scope| format!("{}/{scope}", project::ITEMS))
            .collect();
        // Restrict ranking itself. Post-filtering alone lets other stages consume the window.
        if paths.is_empty() {
            return Ok(serde_json::json!({"revision":snapshot.revision(),"hits":[]}));
        }
        let body = serde_json::json!({
            "query": query, "target_uri": targets, "limit": 24, "level": 2,
            "filter": {"op":"must", "field":"uri", "conds":paths.keys().collect::<Vec<_>>()}
        });
        let (status, bytes) = self
            .send(
                connection,
                Method::POST,
                "/api/v1/search/find",
                &[],
                Some(body),
                self.limits.read_ms,
            )
            .await?;
        if status != 200 {
            return Err(fail(Failure::Upstream));
        }
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|err| Failure::InvalidResponse.with_source("standards search", err))?;
        let rows = value["result"]["resources"]
            .as_array()
            .ok_or_else(|| fail(Failure::InvalidResponse))?;
        if value["status"] != "ok" || rows.len() > 24 {
            return Err(fail(Failure::InvalidResponse));
        }
        let mut hits = Vec::new();
        let mut seen = std::collections::BTreeSet::new();
        for item in rows {
            let uri = item["uri"]
                .as_str()
                .ok_or_else(|| fail(Failure::InvalidResponse))?;
            let id = paths
                .get(uri)
                .ok_or_else(|| fail(Failure::InvalidResponse))?;
            if seen.insert(id) {
                hits.push(serde_json::json!({"id":id,"uri":uri}));
            }
        }
        if snapshot != self.publication(connection).await? {
            return Err(fail(Failure::Conflict));
        }
        Ok(serde_json::json!({"revision":snapshot.revision(),"hits":hits}))
    }

    async fn topic(&self, connection: &Connection, key: &str, uri: &str) -> Result<String> {
        {
            let cache = self.topics.lock().await;
            if cache.key == key
                && let Some(body) = cache.chunks.get(uri)
            {
                return Ok(body.clone());
            }
        }
        self.standard_text(connection, uri).await
    }

    pub(super) async fn standards(
        &self,
        connection: &Connection,
        scope: Option<Topics>,
    ) -> Result<Value> {
        let before = self.publication(connection).await?;
        let (key, map) = self.mapping(connection, &before).await?;
        let mut chunks = before.chunks(&map)?;
        let mut locations = None;
        let mut project = None;
        let scoped = scope.is_some();
        let mut resolve = false;
        if let Some(Topics {
            stage,
            paths,
            mut codes,
            projects,
            resolve: requested,
        }) = scope
        {
            if paths.len() > 1024 || codes.len() > 4096 {
                return Err(fail(Failure::ResponseTooLarge));
            }
            let mapping: Value = serde_json::from_str(&map)
                .map_err(|err| Failure::InvalidResponse.with_source("topic map", err))?;
            let result = project::resolve(&mapping, &projects);
            resolve = requested;
            if resolve && let Ok((_, row)) = &result {
                // Additional topics are opened only when requested by the reader.
                codes.extend(row.required.iter().cloned());
                let mut scoped_locations: BTreeMap<String, Vec<String>> = BTreeMap::new();
                for (path, uri) in &chunks {
                    if row
                        .scopes
                        .iter()
                        .any(|entry| path.strip_prefix(entry).is_some_and(|s| s.starts_with('/')))
                    {
                        scoped_locations
                            .entry(path.clone())
                            .or_default()
                            .push(uri.clone());
                    }
                }
                locations = Some(scoped_locations);
            }
            project = Some((stage, result));
            let uris: std::collections::BTreeSet<_> = codes
                .iter()
                .filter_map(|id| mapping["verification"]["rule_uri_map"][id].as_array())
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let mut wanted: std::collections::BTreeSet<_> = paths.iter().cloned().collect();
            for (path, uri) in &chunks {
                if uris.contains(uri.as_str()) {
                    wanted.insert(path.clone());
                }
            }
            chunks.retain(|(path, _)| path == "RULES.md" || wanted.contains(path));
        }
        let cache_key = &key;
        let mut fresh = Vec::new();
        // Preserve chunk order. A full browse always reads fresh text.
        let mut reads = stream::iter(chunks)
            .map(|(path, uri)| async move {
                let text = if scoped {
                    self.topic(connection, cache_key, &uri).await?
                } else {
                    self.standard_text(connection, &uri).await?
                };
                Ok::<_, super::ImportError>((path, uri, text))
            })
            .buffered(self.limits.requests.min(4));
        let mut remaining = MAX_STANDARDS_BYTES;
        let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
        while let Some((path, uri, text)) = reads.try_next().await? {
            remaining = remaining
                .checked_sub(text.len())
                .ok_or_else(|| fail(Failure::ResponseTooLarge))?;
            fresh.push((uri, text.clone()));
            grouped.entry(path).or_default().push(text);
        }
        let after = Snapshot::parse(&self.standard_text(connection, standards::STATE_URI).await?)?;
        if before != after {
            return Err(fail(Failure::Conflict));
        }
        let mut files = Vec::with_capacity(grouped.len());
        for (path, parts) in grouped {
            let text = standards::assemble(parts)?;
            if text.len() > super::IMPORT_TEXT_MAX_BYTES {
                return Err(fail(Failure::ResponseTooLarge));
            }
            files.push(StandardFile { path, text });
        }
        let classified = standards::catalog::classify_topics(
            &map,
            files.iter().map(|f| (f.path.as_str(), f.text.as_str())),
            scoped,
        );
        let inactive = resolve
            && project.as_ref().is_some_and(|(_, r)| {
                r.as_ref().is_ok_and(|(_, row)| {
                    classified.as_ref().is_some_and(|(catalog, deferred)| {
                        catalog.complete
                            && (!row.required.iter().all(|id| catalog.active.contains(id))
                                || row.codes().any(|item| {
                                    !deferred.contains(item) && !catalog.active.contains(item)
                                }))
                    })
                })
            });
        let catalog = classified.map(|(c, deferred)| dev_doc_protocol::http::RuleCatalog {
            deferred: deferred.into_iter().collect(),
            active: c.active.into_iter().collect(),
            invalid: c.invalid.into_iter().collect(),
            known: c.known.into_iter().collect(),
            complete: c.complete,
        });
        let reply = StandardsReply {
            locations,
            project: project.map(|(stage, result)| lookup(stage, result, inactive)),
            catalog,
            revision: before.revision().to_owned(),
            files,
        };
        let bytes = serde_json::to_vec(&reply)
            .map_err(|err| Failure::InvalidResponse.with_source("standards encode", err))?;
        if bytes.len() > MAX_STANDARDS_BYTES {
            return Err(fail(Failure::ResponseTooLarge));
        }
        if reply.catalog.as_ref().is_some_and(|c| c.complete) {
            let mut cache = self.topics.lock().await;
            if cache.key == key {
                for (uri, text) in fresh {
                    let previous = cache.chunks.get(&uri).map_or(0, String::len);
                    let size = cache
                        .bytes
                        .saturating_sub(previous)
                        .saturating_add(text.len());
                    if size <= MAX_STANDARDS_BYTES {
                        cache.bytes = size;
                        cache.chunks.insert(uri, text);
                    }
                }
            }
        }
        serde_json::from_slice(&bytes)
            .map_err(|err| Failure::InvalidResponse.with_source("standards response", err))
    }
}
