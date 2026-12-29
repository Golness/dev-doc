//! Associate local explanations with validated file state, independently of delivery.
use super::{Error, RuleFile, Selection, Verification};
use crate::adapters::sqlite::rule_display::{self, Binding};
use std::path::Path;

impl Selection {
    fn binding(&self, document: &str) -> Binding {
        let proposal = self
            .pending
            .as_ref()
            .is_some_and(|p| !p.add.is_empty() || !p.remove.is_empty());
        let mut state = self.clone();
        if !proposal {
            // Confirming a review-only candidate does not replace the underlying run.
            state.pending = None;
        }
        Binding {
            proposal,
            revision: state.revision(document),
        }
    }

    /// Read only for the page, using the Worker's verified demand key and current library.
    /// # Errors
    /// Returns storage errors separately from a missing or outdated projection.
    pub fn rule_display(
        &self,
        database: &Path,
        key: &str,
        document: &str,
        library: &str,
    ) -> Result<Option<String>, Error> {
        if !matches!(
            self.verification(document),
            Verification::Verified | Verification::Pending
        ) {
            return Ok(None);
        }
        rule_display::read(database, key, &self.binding(document), library)
    }
}

impl RuleFile {
    /// Publish a validated projection or move its binding following a manual decision.
    /// The caller holds the workspace guard and supplies the observed selection.
    /// # Errors
    /// A failed file comparison rolls back SQLite. Reload after an uncertain commit.
    pub fn save_with_display(
        &self,
        database: &Path,
        key: &str,
        document: &str,
        previous: &Selection,
        display: Option<(&str, &str)>,
        cancelled: &impl Fn() -> bool,
    ) -> Result<(), Error> {
        let before = previous.binding(document);
        let after = self.selection.binding(document);
        let change = match display {
            Some((library, payload)) => rule_display::Update::Replace { library, payload },
            None if before.proposal
                && (previous.automatic == self.selection.automatic
                    || self.selection.verification(document) == Verification::Stale) =>
            {
                rule_display::Update::Discard
            }
            None => rule_display::Update::Rebind(&before),
        };
        rule_display::publish(database, key, &after, change, || {
            if cancelled() {
                return Err(Error::Cancelled);
            }
            self.save()
        })
    }
}
