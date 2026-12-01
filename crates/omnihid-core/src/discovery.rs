use std::collections::{BTreeMap, HashSet};

use crate::db::{known_vendor_name, DeviceDatabase};
use crate::model::{
    AdapterTier, CapabilityManifest, ConnectionMode, DeviceCategory, DeviceStatus,
    HidEndpointInfo, LogicalDevice,
};
use crate::state::{LeaseManager, StateCache};

pub struct DiscoveryEngine {
    pub db: DeviceDatabase,
}

impl DiscoveryEngine {
    pub fn new(db: DeviceDatabase) -> Self {
        Self { db }
    }

    /// Groups raw OS HID endpoints into deduplicated LogicalDevices, enriches them with
    /// vendor names, protocol hints, Tier 3 WebHID fallbacks, conflict warnings, and cached snapshots.
    pub fn build_logical_devices(
        &self,
        endpoints: Vec<HidEndpointInfo>,
        running_processes: &HashSet<String>,
        cache: &StateCache,
        leases: &LeaseManager,
    ) -> Vec<LogicalDevice> {
        let mut grouped: BTreeMap<String, Vec<HidEndpointInfo>> = BTreeMap::new();

        for ep in endpoints {
            let group_key = compute_group_key(&ep);
            grouped.entry(group_key).or_default().push(ep);
        }

        let mut devices = Vec::new();
        for (id, eps) in grouped {
            let first = &eps[0];
            let vid = first.vid;
            let pid = first.pid;

            let serial_number = eps
                .iter()
                .find_map(|e| e.serial_number.clone())
                .filter(|s| !s.trim().is_empty());

            let vendor = eps
                .iter()
                .find_map(|e| e.manufacturer.clone())
                .filter(|s| !s.trim().is_empty())
                .or_else(|| known_vendor_name(vid).map(|s| s.to_string()))
                .unwrap_or_else(|| format!("Vendor {:04X}", vid));

            let name = eps
                .iter()
                .find_map(|e| e.product.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("{} {:04X}:{:04X}", vendor, vid, pid));

            let category = infer_category(&name, &eps);
            let is_system_or_virtual = is_system_virtual_device(vid, pid, &vendor, &name);
            let connection = infer_connection(&name, &eps);
            let config_endpoint = select_config_endpoint(vid, &eps);
            let webhid_fallback = self.db.match_webhid(vid, &eps);
            let conflict_warning = self.db.find_conflicts_for_vid(vid, running_processes);

            let (adapter_tier, protocol_hint) =
                detect_protocol_hint(vid, &eps, webhid_fallback.is_some());

            let status = if leases.is_leased_to_webhid(&id) {
                DeviceStatus::LeasedWebhid
            } else if conflict_warning.is_some() {
                DeviceStatus::ConflictLocked
            } else {
                DeviceStatus::Online
            };

            let snapshot = cache.get(&id).cloned().unwrap_or_default();

            devices.push(LogicalDevice {
                id,
                name,
                vendor,
                category,
                is_system_or_virtual,
                vid,
                pid,
                serial_number,
                connection,
                status,
                adapter_tier,
                protocol_hint,
                endpoints: eps,
                config_endpoint,
                webhid_fallback,
                conflict_warning,
                capabilities: CapabilityManifest::default(),
                writable_controls: Default::default(),
                snapshot,
            });
        }

        // Put real user peripherals first, then system/virtual HID devices
        devices.sort_by_key(|d| (d.is_system_or_virtual, d.name.to_lowercase()));
        devices
    }
}

fn is_system_virtual_device(vid: u16, pid: u16, vendor: &str, name: &str) -> bool {
    let lower_name = name.to_lowercase();
    let lower_vendor = vendor.to_lowercase();
    if lower_name.contains("virtual")
        || lower_name.contains("vhf driver")
        || lower_name.contains("todesk")
        || lower_name.contains("sunlogin")
        || lower_name.contains("parsec")
        || lower_vendor.contains("youqu")
    {
        return true;
    }
    // Common internal OS/motherboard/Intel HID hubs
    if (vid == 0x045E && pid == 0x0000) || vid == 0x8087 || vid == 0x5E2A {
        return true;
    }
    false
}

fn compute_group_key(ep: &HidEndpointInfo) -> String {
    if let Some(serial) = ep
        .serial_number
        .as_deref()
        .map(str::trim)
        .filter(|s| s.len() >= 4)
    {
        return format!("{:04x}:{:04x}:{}", ep.vid, ep.pid, serial.to_lowercase());
    }
    format!("{:04x}:{:04x}", ep.vid, ep.pid)
}

fn infer_category(name: &str, eps: &[HidEndpointInfo]) -> DeviceCategory {
    let lower = name.to_lowercase();
    if lower.contains("headset")
        || lower.contains("cloud")
        || lower.contains("audio")
        || lower.contains("ear")
        || lower.contains("arctis")
    {
        return DeviceCategory::Headset;
    }
    if lower.contains("keyboard")
        || lower.contains("keychron")
        || lower.contains("wooting")
        || lower.contains("k87")
        || lower.contains("k75")
        || lower.contains("g75")
        || lower.contains("ace 60")
        || lower.contains("ace 68")
    {
        return DeviceCategory::Keyboard;
    }
    if lower.contains("mouse") || lower.contains("pro x") || lower.contains("viper") {
        return DeviceCategory::Mouse;
    }
    if lower.contains("receiver") || lower.contains("dongle") || lower.contains("bolt") {
        return DeviceCategory::Receiver;
    }

    let has_mouse = eps.iter().any(|e| e.is_standard_mouse());
    let has_kbd = eps.iter().any(|e| e.is_standard_keyboard());
    if has_mouse && !has_kbd {
        DeviceCategory::Mouse
    } else if has_kbd && !has_mouse {
        DeviceCategory::Keyboard
    } else if has_mouse && has_kbd {
        // Many gaming mice expose a virtual keyboard interface for macros
        DeviceCategory::Mouse
    } else {
        DeviceCategory::Unknown
    }
}

fn infer_connection(name: &str, eps: &[HidEndpointInfo]) -> ConnectionMode {
    let lower = name.to_lowercase();
    if lower.contains("2.4g")
        || lower.contains("receiver")
        || lower.contains("dongle")
        || lower.contains("lightspeed")
        || lower.contains("bolt")
        || lower.contains("wireless")
    {
        return ConnectionMode::Dongle24g;
    }
    if lower.contains("bluetooth") || lower.contains("ble") {
        return ConnectionMode::Bluetooth;
    }
    if eps
        .iter()
        .any(|e| e.path.to_lowercase().contains("bthledevice"))
    {
        return ConnectionMode::Bluetooth;
    }
    ConnectionMode::Wired
}

fn select_config_endpoint(vid: u16, eps: &[HidEndpointInfo]) -> Option<HidEndpointInfo> {
    // 1. VIA standard raw HID channel
    if let Some(via) = eps.iter().find(|e| e.is_via_channel()) {
        return Some(via.clone());
    }
    // 2. Logitech HID++ 2.0 long report channel (UsagePage 0xFF00, Usage 0x02 preferred over 0x01)
    if vid == 0x046D {
        if let Some(long_ep) = eps
            .iter()
            .find(|e| e.usage_page == 0xFF00 && e.usage == 0x0002)
        {
            return Some(long_ep.clone());
        }
        if let Some(short_ep) = eps
            .iter()
            .find(|e| e.usage_page == 0xFF00 && e.usage == 0x0001)
        {
            return Some(short_ep.clone());
        }
    }
    // 3. Any vendor-defined UsagePage (>= 0xFF00) with output or feature reports
    if let Some(vendor_ep) = eps
        .iter()
        .find(|e| e.is_vendor_config_channel() && (e.output_report_len > 0 || e.feature_report_len > 0))
    {
        return Some(vendor_ep.clone());
    }
    eps.iter().find(|e| e.is_vendor_config_channel()).cloned()
}

fn detect_protocol_hint(
    vid: u16,
    eps: &[HidEndpointInfo],
    has_webhid: bool,
) -> (AdapterTier, Option<String>) {
    if eps.iter().any(|e| e.is_via_channel()) {
        return (AdapterTier::Native, Some("qmk_via".to_string()));
    }
    if vid == 0x046D && eps.iter().any(|e| e.usage_page == 0xFF00) {
        return (AdapterTier::Native, Some("logitech_hidpp20".to_string()));
    }
    if has_webhid {
        return (AdapterTier::WebhidOnly, Some("webhid_container".to_string()));
    }
    (AdapterTier::Unknown, None)
}
