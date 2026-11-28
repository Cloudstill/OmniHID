use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::model::{DeviceSnapshot, DeviceStatus};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LeaseOwner {
    NativeCore,
    WebHidContainer { tab_id: String },
}

/// Coordinates exclusive access between Native Rust HID handles and Electron's WebHID tabs.
#[derive(Debug, Default)]
pub struct LeaseManager {
    leases: HashMap<String, LeaseOwner>,
}

impl LeaseManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn owner_of(&self, device_id: &str) -> LeaseOwner {
        self.leases
            .get(device_id)
            .cloned()
            .unwrap_or(LeaseOwner::NativeCore)
    }

    pub fn is_leased_to_webhid(&self, device_id: &str) -> bool {
        matches!(
            self.leases.get(device_id),
            Some(LeaseOwner::WebHidContainer { .. })
        )
    }

    /// Hand off HID transport ownership from Native Core to an embedded WebHID tab.
    pub fn acquire_webhid_lease(&mut self, device_id: &str, tab_id: &str) {
        self.leases.insert(
            device_id.to_string(),
            LeaseOwner::WebHidContainer {
                tab_id: tab_id.to_string(),
            },
        );
    }

    /// Return HID transport ownership back to Native Core when WebHID tab closes or idles out.
    pub fn release_webhid_lease(&mut self, device_id: &str) -> bool {
        self.leases.remove(device_id).is_some()
    }

    /// Release all leases held by a specific WebHID tab (e.g., on tab close or crash).
    pub fn release_tab_leases(&mut self, tab_id: &str) -> Vec<String> {
        let released: Vec<String> = self
            .leases
            .iter()
            .filter_map(|(dev_id, owner)| match owner {
                LeaseOwner::WebHidContainer { tab_id: t } if t == tab_id => Some(dev_id.clone()),
                _ => None,
            })
            .collect();
        for id in &released {
            self.leases.remove(id);
        }
        released
    }
}

/// Persistent local snapshot cache so sleeping wireless devices still show
/// their last known battery level & settings immediately on startup or idle.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct StateCache {
    #[serde(skip)]
    file_path: Option<PathBuf>,
    pub snapshots: HashMap<String, DeviceSnapshot>,
}

impl StateCache {
    pub fn load_or_default(path: impl AsRef<Path>) -> Self {
        let path_buf = path.as_ref().to_path_buf();
        if let Ok(raw) = fs::read_to_string(&path_buf) {
            if let Ok(mut parsed) = serde_json::from_str::<StateCache>(&raw) {
                parsed.file_path = Some(path_buf);
                return parsed;
            }
        }
        Self {
            file_path: Some(path_buf),
            snapshots: HashMap::new(),
        }
    }

    pub fn get(&self, device_id: &str) -> Option<&DeviceSnapshot> {
        self.snapshots.get(device_id)
    }

    pub fn update(&mut self, device_id: &str, mut snapshot: DeviceSnapshot) {
        snapshot.last_seen = Some(Utc::now());
        self.snapshots.insert(device_id.to_string(), snapshot);
    }

    pub fn save(&self) -> std::io::Result<()> {
        if let Some(path) = &self.file_path {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let content = serde_json::to_string_pretty(self)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
            fs::write(path, content)?;
        }
        Ok(())
    }
}

/// Computes the next FSM state based on transport probe outcome and active lease.
pub fn transition_status(
    current: DeviceStatus,
    leased_to_webhid: bool,
    probe_ok: bool,
    conflict_locked: bool,
    timed_out: bool,
) -> DeviceStatus {
    if leased_to_webhid {
        return DeviceStatus::LeasedWebhid;
    }
    if conflict_locked {
        return DeviceStatus::ConflictLocked;
    }
    if probe_ok {
        return DeviceStatus::Online;
    }
    if timed_out {
        return DeviceStatus::Sleeping;
    }
    current
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_handoff_lifecycle() {
        let mut mgr = LeaseManager::new();
        assert!(!mgr.is_leased_to_webhid("dev-1"));

        mgr.acquire_webhid_lease("dev-1", "tab-atk");
        assert!(mgr.is_leased_to_webhid("dev-1"));
        assert_eq!(
            transition_status(DeviceStatus::Online, true, false, false, false),
            DeviceStatus::LeasedWebhid
        );

        let released = mgr.release_tab_leases("tab-atk");
        assert_eq!(released, vec!["dev-1".to_string()]);
        assert!(!mgr.is_leased_to_webhid("dev-1"));
    }

    #[test]
    fn sleep_and_conflict_transitions() {
        assert_eq!(
            transition_status(DeviceStatus::Online, false, false, false, true),
            DeviceStatus::Sleeping
        );
        assert_eq!(
            transition_status(DeviceStatus::Sleeping, false, true, false, false),
            DeviceStatus::Online
        );
        assert_eq!(
            transition_status(DeviceStatus::Online, false, false, true, false),
            DeviceStatus::ConflictLocked
        );
    }
}
