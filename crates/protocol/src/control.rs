//! Private Host/Worker control messages.

pub const INSTANCE_BYTES: usize = 16;
pub const SECRET_BYTES: usize = 32;

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum HostControl {
    Start {
        version: u32,
        instance: String,
        secret: String,
        database: String,
        #[serde(rename = "openVikingWorker")]
        open_viking_worker: OpenVikingWorker,
    },
    Shutdown,
}

/// Startup-only limits. Validate the entire snapshot before acquiring runtime resources.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenVikingWorker {
    pub imports: usize,
    pub requests: usize,
    pub probes: usize,
    pub connect_ms: u64,
    pub index_timeout_ms: u64,
    pub index_poll_ms: u64,
    pub ready_timeout_ms: u64,
    pub ready_poll_ms: u64,
    pub model_check_ms: u64,
    pub health_ms: u64,
    pub read_ms: u64,
    pub metadata_ms: u64,
    pub prepare_ms: u64,
    pub publish_ms: u64,
}

impl OpenVikingWorker {
    /// Keep resource ceilings independent of the Host's validation.
    pub fn is_valid(&self) -> bool {
        (1..=3).contains(&self.imports)
            && (1..=16).contains(&self.requests)
            && (1..=2).contains(&self.probes)
            && (100..=15_000).contains(&self.connect_ms)
            && (1_000..=600_000).contains(&self.index_timeout_ms)
            && (100..=10_000).contains(&self.index_poll_ms)
            && self.index_poll_ms <= self.index_timeout_ms
            && (1_000..=300_000).contains(&self.ready_timeout_ms)
            && (100..=5_000).contains(&self.ready_poll_ms)
            && self.ready_poll_ms <= self.ready_timeout_ms
            && (100..=15_000).contains(&self.model_check_ms)
            && (100..=10_000).contains(&self.health_ms)
            && (100..=15_000).contains(&self.read_ms)
            && (100..=30_000).contains(&self.metadata_ms)
            && (100..=60_000).contains(&self.prepare_ms)
            && (1_000..=600_000).contains(&self.publish_ms)
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkerControl {
    Ready {
        instance: String,
        port: u16,
        version: u32,
        bundle_version: String,
    },
}

impl std::fmt::Debug for HostControl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Start {
                version, instance, ..
            } => f
                .debug_struct("Start")
                .field("version", version)
                .field("instance", instance)
                .field("secret", &"[REDACTED]")
                .finish_non_exhaustive(),
            _ => f.write_str("HostControl"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("../../../tests/support/defaults.rs");
    #[test]
    fn host_and_worker_share_startup_limits() -> Result<(), serde_json::Error> {
        let template: serde_json::Value = packaged_defaults()?;
        let samples: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../tests/fixtures/worker-defaults.json"))?;
        for sample in samples {
            let mut limits = template["openVikingWorker"].clone();
            if let Some(fields) = sample["override"].as_object() {
                for (key, value) in fields {
                    limits[key] = value.clone();
                }
            }
            let accepted = serde_json::from_value::<OpenVikingWorker>(limits)
                .is_ok_and(|config| config.is_valid());
            assert_eq!(sample["valid"], accepted, "{sample}");
        }
        Ok(())
    }

    #[test]
    fn debug_redacts_start_secret_without_changing_wire() -> Result<(), serde_json::Error> {
        let sample: serde_json::Value = packaged_defaults()?;
        let control = HostControl::Start {
            open_viking_worker: serde_json::from_value(sample["openVikingWorker"].clone())?,
            version: crate::VERSION,
            instance: "test".into(),
            secret: "fake-handshake-secret".into(),
            database: "private-path".into(),
        };
        assert!(!format!("{control:?}").contains("fake-handshake-secret"));
        assert!(!format!("{control:?}").contains("private-path"));
        assert_eq!(
            serde_json::to_value(&control)?["secret"],
            "fake-handshake-secret"
        );
        Ok(())
    }
}
