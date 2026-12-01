use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceCategory {
    Mouse,
    Keyboard,
    Headset,
    Receiver,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionMode {
    Wired,
    Dongle24g,
    Bluetooth,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceStatus {
    Online,
    Sleeping,
    ConflictLocked,
    LeasedWebhid,
    Disconnected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdapterTier {
    Native,
    Declarative,
    WebhidOnly,
    Unknown,
}

/// Raw OS-level HID interface descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HidEndpointInfo {
    pub path: String,
    pub vid: u16,
    pub pid: u16,
    pub version_number: u16,
    pub usage_page: u16,
    pub usage: u16,
    pub interface_number: Option<i32>,
    pub input_report_len: u16,
    pub output_report_len: u16,
    pub feature_report_len: u16,
    pub manufacturer: Option<String>,
    pub product: Option<String>,
    pub serial_number: Option<String>,
}

impl HidEndpointInfo {
    /// Returns true if this interface is likely a vendor-defined configuration channel
    /// rather than standard OS keyboard/mouse/consumer input.
    pub fn is_vendor_config_channel(&self) -> bool {
        self.usage_page >= 0xFF00
    }

    pub fn is_via_channel(&self) -> bool {
        self.usage_page == 0xFF60 && self.usage == 0x0061
    }

    pub fn is_standard_mouse(&self) -> bool {
        self.usage_page == 0x0001 && self.usage == 0x0002
    }

    pub fn is_standard_keyboard(&self) -> bool {
        self.usage_page == 0x0001 && self.usage == 0x0006
    }

    pub fn vid_hex(&self) -> String {
        format!("0x{:04X}", self.vid)
    }

    pub fn pid_hex(&self) -> String {
        format!("0x{:04X}", self.pid)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebHidFallback {
    pub id: String,
    pub vendor: String,
    pub label: String,
    pub url: String,
    pub allowed_origins: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConflictWarning {
    pub vendor: String,
    pub driver_name: String,
    pub running_processes: Vec<String>,
    pub advice: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct BatteryCapability {
    pub readable: bool,
    pub has_charging_state: bool,
    pub has_voltage: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MouseCapability {
    pub dpi_min: u32,
    pub dpi_max: u32,
    pub dpi_step: u32,
    pub max_stages: u8,
    pub polling_rates_hz: Vec<u16>,
    pub lod_mm: Vec<u8>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct KeyboardCapability {
    pub protocol: String,
    pub layers: u8,
    pub rapid_trigger: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CapabilityManifest {
    pub battery: Option<BatteryCapability>,
    pub mouse: Option<MouseCapability>,
    pub keyboard: Option<KeyboardCapability>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BatteryReading {
    pub level_percent: u8,
    pub charging: bool,
    pub voltage_mv: Option<u16>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MouseState {
    pub current_dpi: Option<u32>,
    pub dpi_stages: Vec<u32>,
    pub polling_rate_hz: Option<u16>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct KeyboardState {
    pub protocol_version: Option<u16>,
    pub layer_count: Option<u8>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DeviceSnapshot {
    pub battery: Option<BatteryReading>,
    pub mouse: Option<MouseState>,
    pub keyboard: Option<KeyboardState>,
    pub last_seen: Option<DateTime<Utc>>,
}

/// Settings supported by the matched CLI writer, independent of read-only hardware capabilities.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WritableControls {
    pub polling_rates_hz: Vec<u16>,
    pub dpi: bool,
}

/// High-level deduplicated logical peripheral presented to the UI & tray.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LogicalDevice {
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub category: DeviceCategory,
    pub is_system_or_virtual: bool,
    pub vid: u16,
    pub pid: u16,
    pub serial_number: Option<String>,
    pub connection: ConnectionMode,
    pub status: DeviceStatus,
    pub adapter_tier: AdapterTier,
    pub protocol_hint: Option<String>,
    pub endpoints: Vec<HidEndpointInfo>,
    pub config_endpoint: Option<HidEndpointInfo>,
    pub webhid_fallback: Option<WebHidFallback>,
    pub conflict_warning: Option<ConflictWarning>,
    pub capabilities: CapabilityManifest,
    #[serde(default)]
    pub writable_controls: WritableControls,
    pub snapshot: DeviceSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HotplugEvent {
    Arrived { device_path: Option<String> },
    Removed { device_path: Option<String> },
}
