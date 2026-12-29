//! Bounded cancellation identities for private Host requests, including cancel-before-admit races.
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

#[derive(Default)]
pub(crate) struct Cancellations(Mutex<HashMap<String, Entry>>);

struct Entry {
    token: Arc<AtomicBool>,
    admitted: bool,
    expires: Instant,
}

impl Cancellations {
    const MAX_ENTRIES: usize = 256;
    const EARLY_CANCEL_TTL: Duration = Duration::from_secs(30);

    pub(crate) fn admit(&self, id: &str) -> Option<Arc<AtomicBool>> {
        let mut entries = self.0.lock().ok()?;
        entries.retain(|_, entry| entry.admitted || entry.expires > Instant::now());
        if let Some(entry) = entries.get_mut(id) {
            if entry.admitted {
                return None;
            }
            entry.admitted = true;
            return Some(entry.token.clone());
        }
        if entries.len() >= Self::MAX_ENTRIES {
            return None;
        }
        let token = Arc::new(AtomicBool::new(false));
        entries.insert(
            id.to_owned(),
            Entry {
                token: token.clone(),
                admitted: true,
                expires: Instant::now() + Self::EARLY_CANCEL_TTL,
            },
        );
        Some(token)
    }

    pub(crate) fn cancel(&self, id: &str) -> bool {
        let Ok(mut entries) = self.0.lock() else {
            return false;
        };
        entries.retain(|_, entry| entry.admitted || entry.expires > Instant::now());
        if let Some(entry) = entries.get(id) {
            entry.token.store(true, Ordering::Release);
            return true;
        }
        if entries.len() >= Self::MAX_ENTRIES {
            return false;
        }
        entries.insert(
            id.to_owned(),
            Entry {
                token: Arc::new(AtomicBool::new(true)),
                admitted: false,
                expires: Instant::now() + Self::EARLY_CANCEL_TTL,
            },
        );
        true
    }

    pub(crate) fn finish(&self, id: &str) {
        if let Ok(mut entries) = self.0.lock() {
            entries.remove(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_before_admission_is_retained_and_bounded() {
        let registry = Cancellations::default();
        assert!(registry.cancel("first"));
        assert!(
            registry
                .admit("first")
                .is_some_and(|token| token.load(Ordering::Acquire))
        );
        assert!(registry.admit("first").is_none());
        registry.finish("first");
        for id in 0..256 {
            assert!(registry.cancel(&id.to_string()));
        }
        assert!(!registry.cancel("overflow"));
        assert!(registry.admit("overflow").is_none());
    }
}
