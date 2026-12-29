//! Resolve one project in the verified publication. Never use a caller-supplied name as a URI.
use crate::applicable::{Catalog, project::valid_name, valid_code};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

pub const ITEMS: &str = "viking://resources/development-standards/items";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Record {
    #[serde(skip)]
    pub version: String,
    pub scopes: Vec<String>,
    pub required: Vec<String>,
    pub stages: Stages,
    #[serde(rename = "readAlso")]
    pub read_also: BTreeMap<String, Vec<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stages {
    pub coding: Stage,
    pub design: Stage,
    pub review: Stage,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stage {
    pub eligible: Vec<String>,
    pub scenes: Vec<Scene>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scene {
    pub ids: Vec<String>,
    pub when: String,
}

#[derive(Debug, PartialEq)]
pub enum Problem {
    Missing,
    Unsupported,
    Unregistered,
    Ambiguous,
    Invalid,
}

impl Record {
    pub fn codes(&self) -> impl Iterator<Item = &String> {
        let mut seen = HashSet::new();
        self.required
            .iter()
            .chain(&self.stages.coding.eligible)
            .chain(&self.stages.design.eligible)
            .chain(&self.stages.review.eligible)
            .filter(move |id| seen.insert(*id))
    }

    pub fn active(&self, catalog: &Catalog) -> bool {
        self.codes().all(|id| catalog.active.contains(id))
    }

    fn valid(&self, name: &str, map: &Value) -> bool {
        let own = format!("projects/{name}");
        let files = &map["verification"]["uri_map"];
        let rules = &map["verification"]["rule_uri_map"];
        let mut scopes = HashSet::new();
        if self.scopes.len() > super::MAX_FILES
            || !self.scopes.contains(&own)
            || self.scopes.iter().any(|scope| {
                let public = valid_name(scope) && !matches!(scope.as_str(), "projects" | "stacks")
                    || scope.strip_prefix("stacks/").is_some_and(valid_name);
                !(public || scope == &own)
                    || !scopes.insert(scope)
                    || files[format!("{scope}/REQUIRED.md")].is_null()
            })
            || self.required.iter().collect::<HashSet<_>>().len() != self.required.len()
        {
            return false;
        }
        for stage in [
            &self.stages.design,
            &self.stages.coding,
            &self.stages.review,
        ] {
            let eligible: HashSet<_> = stage.eligible.iter().collect();
            let mut seen = HashSet::new();
            if eligible.len() != stage.eligible.len()
                || self.required.iter().any(|id| eligible.contains(id))
                || stage.scenes.len() > 4096
                || stage.scenes.iter().any(|s| {
                    s.when.trim().is_empty()
                        || s.when.len() > 4096
                        || !seen.insert(&s.when)
                        || s.ids.is_empty()
                        || s.ids.iter().collect::<HashSet<_>>().len() != s.ids.len()
                        || s.ids.iter().any(|id| !eligible.contains(id))
                })
            {
                return false;
            }
        }
        let active: HashSet<_> = self.codes().collect();
        let Some(items) = map["verification"]["items"].as_object() else {
            return false;
        };
        if active.len() > 4096
            || self.read_also.iter().any(|(id, refs)| {
                !active.contains(id)
                    || refs.is_empty()
                    || refs.iter().collect::<HashSet<_>>().len() != refs.len()
                    || refs.iter().any(|key| key == id || !active.contains(key))
            })
        {
            return false;
        }
        let allowed = |uri: &str| {
            self.scopes
                .iter()
                .any(|s| uri.starts_with(&format!("{ITEMS}/{s}/")))
        };
        if items
            .values()
            .filter_map(|v| v["uri"].as_str())
            .filter(|u| allowed(u))
            .count()
            != active.len()
        {
            return false;
        }
        active.into_iter().all(|id| {
            let Some(item) = items.get(id) else {
                return false;
            };
            valid_code(id)
                && item["sha256"].as_str().is_some_and(super::sha)
                && self.scopes.iter().any(|scope| {
                    item["uri"] == format!("{ITEMS}/{scope}/{id}.md")
                        && rules[id].as_array().is_some_and(|uris| {
                            !uris.is_empty()
                                && uris.iter().all(|uri| {
                                    uri.as_str().is_some_and(|s| {
                                        s.starts_with(&format!("{}/{scope}/", super::ROOT))
                                    })
                                })
                        })
                })
        })
    }
}

pub fn resolve(map: &Value, names: &[String]) -> Result<(String, Record), Problem> {
    if names.len() > 2 || names.iter().any(|s| !valid_name(s)) {
        return Err(Problem::Invalid);
    }
    let index = map.get("project_index").ok_or(Problem::Missing)?;
    if index["schema"].as_u64().ok_or(Problem::Invalid)? != 2 {
        return Err(Problem::Unsupported);
    }
    let projects = index["projects"].as_object().ok_or(Problem::Invalid)?;
    let mut matches = names.iter().filter(|name| projects.contains_key(*name));
    let name = matches.next().ok_or(Problem::Unregistered)?;
    if matches.any(|other| other != name) {
        return Err(Problem::Ambiguous);
    }
    let mut record: Record =
        serde_json::from_value(projects[name].clone()).map_err(|_| Problem::Invalid)?;
    if !record.valid(name, map) {
        return Err(Problem::Invalid);
    }
    // Scope the digest to this project's resolved index and published file contents.
    let mut hash = Sha256::new();
    hash.update(name);
    hash.update(projects[name].to_string());
    for id in record.codes() {
        hash.update(map["verification"]["items"][id].to_string());
    }
    let files = map["files"].as_object().ok_or(Problem::Invalid)?;
    for (path, digest) in files {
        if record
            .scopes
            .iter()
            .any(|scope| path.strip_prefix(scope).is_some_and(|p| p.starts_with('/')))
        {
            hash.update([0]);
            hash.update(path);
            hash.update([0]);
            hash.update(digest.as_str().ok_or(Problem::Invalid)?);
        }
    }
    record.version = format!("{:x}", hash.finalize());
    Ok((name.clone(), record))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exact_matches_and_scope_isolation() -> Result<(), Problem> {
        let row = json!({"scopes":["projects/demo","java"],"required":["DEMO-1"],"readAlso":{"DEMO-1":["JAVA-1"]},"stages":{"coding":{"eligible":["JAVA-1"],"scenes":[{"ids":["JAVA-1"],"when":"query"}]},"design":{"eligible":[],"scenes":[]},"review":{"eligible":[],"scenes":[]}}});
        let mut map = json!({"files":{},"project_index":{"schema":2,"projects":{"demo":row,"other":{}}},
            "verification":{"items":{"JAVA-1":{"uri":format!("{ITEMS}/java/JAVA-1.md"),"sha256":"a".repeat(64)},"DEMO-1":{"uri":format!("{ITEMS}/projects/demo/DEMO-1.md"),"sha256":"a".repeat(64)}},"uri_map":{"projects/demo/REQUIRED.md":"a","java/REQUIRED.md":"b"},
            "rule_uri_map":{"DEMO-1":[format!("{}/projects/demo/file.md", super::super::ROOT)],"JAVA-1":[format!("{}/java/type.md", super::super::ROOT)]}}});
        let names = ["demo".into()];
        let version = resolve(&map, &names)?.1.version;
        map["files"]["rust/other.md"] = json!("changed");
        assert_eq!(version, resolve(&map, &names)?.1.version);
        map["files"]["java/type.md"] = json!("changed");
        assert_ne!(version, resolve(&map, &names)?.1.version);
        assert_eq!(
            resolve(&map, &["clone".into(), "demo".into()])?
                .1
                .codes()
                .count(),
            2
        );
        assert_eq!(
            resolve(&map, &["demo".into(), "other".into()]).err(),
            Some(Problem::Ambiguous)
        );
        assert_eq!(
            resolve(&map, &["DEMO".into()]).err(),
            Some(Problem::Unregistered)
        );
        for (key, value) in [
            ("scopes", json!(["projects/demo", "projects/other"])),
            ("scopes", json!(["projects/demo"])),
            ("scopes", json!(["java"])),
            ("required", json!(["JAVA-1"])),
            ("required", json!(["DEMO-2"])),
            ("readAlso", json!({"JAVA-1":["JAVA-1"]})),
            ("stages", json!({})),
        ] {
            let mut broken = map.clone();
            broken["project_index"]["projects"]["demo"][key] = value;
            assert_eq!(resolve(&broken, &names).err(), Some(Problem::Invalid));
        }
        map["project_index"]["schema"] = json!(1);
        assert_eq!(resolve(&map, &names).err(), Some(Problem::Unsupported));
        assert_eq!(resolve(&json!({}), &names).err(), Some(Problem::Missing));
        Ok(())
    }
}
