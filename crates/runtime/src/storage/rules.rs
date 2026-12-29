//! Resolve the saved input again at commit. No workspace guard spans a network call.
use super::{Value, check_cancelled};
use dev_doc_core::{
    applicable::{Catalog, Change, Decision, Verification, project::Identity},
    documents::FileSelection,
    workspace::{WorkspaceError as Error, WorkspaceLocation},
};
use dev_doc_protocol::http::{
    ProjectIdentity, RuleCatalog, RuleChange, RuleDecision, RuleVerification, WorkspaceReply,
};
use dev_doc_protocol::rule_display::Display;

fn validate_display(display: &Display) -> Result<(), Error> {
    use dev_doc_core::applicable::valid_code;
    use dev_doc_protocol::rule_display::{Decision, Source};
    let mut seen = std::collections::BTreeSet::new();
    if display.library.len() != 64
        || !display
            .library
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        || display.rows.len() > 8192
        || display.evidence.len() > 4096
        || display.rows.iter().any(|row| {
            !valid_code(&row.id)
                || !seen.insert(&row.id)
                || row.sources.is_empty()
                || row.sources.len() > 6
                || row
                    .sources
                    .iter()
                    .enumerate()
                    .any(|(i, source)| row.sources[..i].contains(source))
                || row.sources.contains(&Source::Scene) != row.when.is_some()
                || matches!(row.decision, Decision::Negative) != row.category.is_some()
                || row.manually_excluded == Some(false)
                || row
                    .when
                    .as_ref()
                    .is_some_and(|s| s.trim().is_empty() || s.encode_utf16().count() > 4096)
        })
        || display.evidence.iter().any(|e| {
            !seen.contains(&e.id)
                || e.reason.encode_utf16().count() > 240
                || e.quote.encode_utf16().count() > 1209
        })
    {
        return Err(Error::UnsupportedFile);
    }
    Ok(())
}
fn verified(c: &RuleCatalog) -> Result<Catalog, Error> {
    let catalog = Catalog {
        active: c.active.iter().cloned().collect(),
        invalid: c.invalid.iter().cloned().collect(),
        known: c.known.iter().cloned().collect(),
        complete: c.complete,
    };
    let deferred: dev_doc_core::applicable::Codes = c.deferred.iter().cloned().collect();
    if !deferred.is_subset(&catalog.known)
        || !deferred.is_disjoint(&catalog.active)
        || !deferred.is_disjoint(&catalog.invalid)
        || catalog.known.is_empty()
        || catalog.known.len() > 4096
        || !catalog.active.is_disjoint(&catalog.invalid)
        || !catalog.active.is_subset(&catalog.known)
        || !catalog.invalid.is_subset(&catalog.known)
        || catalog
            .known
            .iter()
            .any(|id| !dev_doc_core::applicable::valid_code(id))
        || (catalog.complete
            && catalog.active.len() + catalog.invalid.len() + deferred.len() != catalog.known.len())
    {
        return Err(Error::UnsupportedFile);
    }
    Ok(catalog)
}

pub(super) fn execute(
    location: &WorkspaceLocation,
    database: &std::path::Path,
    workspace: &str,
    file: FileSelection<'_>,
    request: &RuleChange,
    cancelled: &impl Fn() -> bool,
) -> Result<Value, Error> {
    let input = location.rule_input(&file, cancelled)?;
    let mut rules = location.rule_file(&file)?;
    let mut initialized = rules.exists();
    let selection = &mut rules.selection;
    let revision = selection.revision(&input.revision);
    let key = || location.requirement_key(workspace, file.directory, file.path);
    let previous = selection.clone();
    let mut projection = None;
    match request {
        RuleChange::Add {
            revision: expected, ..
        }
        | RuleChange::Remove {
            revision: expected, ..
        }
        | RuleChange::Clean {
            revision: expected, ..
        }
        | RuleChange::Confirm {
            revision: expected, ..
        } if *expected != revision => return Err(Error::FileChanged),
        _ => {}
    }
    let codes = |items: &Vec<String>| items.iter().cloned().collect();
    let mutation = match request {
        RuleChange::Display {
            revision: expected,
            library,
        } => {
            if *expected != revision {
                return Err(Error::FileChanged);
            }
            let display = selection
                .rule_display(database, &key()?, &input.revision, library)?
                .map(|payload| {
                    let data: Display =
                        serde_json::from_str(&payload).map_err(|_| Error::UnsupportedFile)?;
                    validate_display(&data)?;
                    if data.library != *library {
                        return Err(Error::UnsupportedFile);
                    }
                    Ok(Box::new(data))
                })
                .transpose()?;
            return Ok(Value::Rules(Box::new(WorkspaceReply::RuleDisplay {
                display,
            })));
        }
        RuleChange::Read => None,
        RuleChange::Confirm {
            codes: ids,
            catalog,
            ..
        } => {
            // Each manual confirmation rechecks its own IDs; earlier batches can already be saved.
            if !catalog.complete
                || ids.iter().any(|id| {
                    selection.excluded.contains(id)
                        || selection.automatic.contains(id)
                        || selection.added.contains(id)
                })
            {
                return Err(Error::FileChanged);
            }
            if let Some(decision) = &selection.pending {
                if decision.document != input.revision
                    || !decision.add.is_empty()
                    || !decision.remove.is_empty()
                    || ids.iter().any(|id| !decision.review.contains(id))
                {
                    return Err(Error::FileChanged);
                }
                selection.pending = None;
            }
            Some((Change::Add(codes(ids)), catalog))
        }
        RuleChange::Parse {
            display,
            pending,
            fingerprint,
            codes: ids,
            catalog,
            revision,
        } => {
            if selection.revision(&input.revision) != *revision
                || input.requirement.trim().is_empty()
                || !catalog.complete
                || catalog
                    .deferred
                    .iter()
                    .any(|id| selection.automatic.contains(id) && !selection.excluded.contains(id))
            {
                return Err(Error::FileChanged);
            }
            let proposal = pending.as_ref().map(|p| Decision {
                token: p.token.clone(),
                library: p.library.clone(),
                fingerprint: p.fingerprint.clone(),
                document: p.document.clone(),
                add: p.add.clone(),
                remove: p.remove.clone(),
                review: p.review.clone(),
            });
            selection.record_analysis(
                &input.revision,
                fingerprint.clone(),
                codes(ids),
                proposal,
                &verified(catalog)?,
            )?;
            if let Some(data) = display {
                validate_display(data)?;
                if fingerprint.is_none()
                    || pending.as_ref().is_some_and(|p| p.library != data.library)
                {
                    return Err(Error::FileChanged);
                }
                let payload = serde_json::to_string(data).map_err(|_| Error::UnsupportedFile)?;
                if payload.len() + 128 > 2 * 1024 * 1024 {
                    return Err(Error::BudgetExceeded);
                }
                projection = Some((data.library.as_str(), payload));
            }
            None
        }
        RuleChange::Add {
            codes: ids,
            catalog,
            ..
        } => Some((Change::Add(codes(ids)), catalog)),
        RuleChange::Remove {
            codes: ids,
            catalog,
            ..
        } => Some((Change::Remove(codes(ids)), catalog)),
        RuleChange::Clean {
            codes: ids,
            catalog,
            ..
        } => Some((Change::Clean(codes(ids)), catalog)),
    };
    if let Some((change, raw)) = mutation {
        let catalog = verified(raw)?;
        selection.apply(&change, &catalog)?;
    }
    if !matches!(request, RuleChange::Read) {
        check_cancelled(cancelled)?;
        if location.rule_input(&file, cancelled)?.revision != input.revision {
            return Err(Error::FileChanged);
        }
        check_cancelled(cancelled)?;
        rules.save_with_display(
            database,
            &key()?,
            &input.revision,
            &previous,
            projection
                .as_ref()
                .map(|(library, payload)| (*library, payload.as_str())),
            cancelled,
        )?;
        initialized = true;
    }
    let selection = rules.selection;
    Ok(Value::Rules(Box::new(WorkspaceReply::ApplicableRules {
        revision: selection.revision(&input.revision),
        verification: match selection.verification(&input.revision) {
            Verification::Pending => RuleVerification::Pending,
            Verification::Stale => RuleVerification::Stale,
            Verification::Verified => RuleVerification::Verified,
            Verification::Missing => RuleVerification::Missing,
        },
        selected: selection.selected().into_iter().collect(),
        pending: selection.pending.map(|p| RuleDecision {
            token: p.token,
            library: p.library,
            fingerprint: p.fingerprint,
            document: p.document,
            add: p.add,
            remove: p.remove,
            review: p.review,
        }),
        document_revision: input.revision,
        fingerprint: selection.fingerprint.clone(),
        added: selection.added.into_iter().collect(),
        excluded: selection.excluded.into_iter().collect(),
        initialized,
        requirement: input.requirement,
        design: input.design,
        identity: match input.identity {
            Identity::Declared(id) => ProjectIdentity::Declared { id },
            Identity::Names { git, directory } => ProjectIdentity::Names { git, directory },
            Identity::Invalid => ProjectIdentity::Invalid,
            Identity::Duplicate => ProjectIdentity::Duplicate,
            Identity::Unreadable => ProjectIdentity::Unreadable,
        },
    })))
}
