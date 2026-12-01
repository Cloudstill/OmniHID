export type DeviceCategory = 'mouse' | 'keyboard' | 'headset' | 'receiver' | 'unknown';
export type ConnectionMode = 'wired' | 'dongle_24g' | 'bluetooth' | 'unknown';
export type DeviceStatus = 'online' | 'sleeping' | 'conflict_locked' | 'leased_webhid' | 'disconnected';
export type AdapterTier = 'native' | 'declarative' | 'webhid_only' | 'unknown';

export interface HidEndpointInfo {
  path: string;
  vid: number;
  pid: number;
  version_number: number;
  usage_page: number;
  usage: number;
  interface_number: number | null;
  input_report_len: number;
  output_report_len: number;
  feature_report_len: number;
  manufacturer: string | null;
  product: string | null;
  serial_number: string | null;
}

export interface WebHidFallback {
  id: string;
  vendor: string;
  label: string;
  url: string;
  allowed_origins: string[];
}

export interface ConflictWarning {
  vendor: string;
  driver_name: string;
  running_processes: string[];
  advice: string;
}

export interface BatteryReading {
  level_percent: number;
  charging: boolean;
  voltage_mv: number | null;
  updated_at: string;
}

export interface MouseState {
  current_dpi: number | null;
  dpi_stages: number[];
  polling_rate_hz: number | null;
}

export interface KeyboardState {
  protocol_version: number | null;
  layer_count: number | null;
}

export interface DeviceSnapshot {
  battery: BatteryReading | null;
  mouse: MouseState | null;
  keyboard: KeyboardState | null;
  last_seen: string | null;
}

export interface CapabilityManifest {
  battery: { readable: boolean; has_charging_state: boolean; has_voltage: boolean } | null;
  mouse: {
    dpi_min: number;
    dpi_max: number;
    dpi_step: number;
    max_stages: number;
    polling_rates_hz: number[];
    lod_mm: number[];
  } | null;
  keyboard: {
    protocol: string;
    layers: number;
    rapid_trigger: boolean;
  } | null;
}

export interface LogicalDevice {
  id: string;
  name: string;
  vendor: string;
  category: DeviceCategory;
  is_system_or_virtual: boolean;
  vid: number;
  pid: number;
  serial_number: string | null;
  connection: ConnectionMode;
  status: DeviceStatus;
  adapter_tier: AdapterTier;
  protocol_hint: string | null;
  endpoints: HidEndpointInfo[];
  config_endpoint: HidEndpointInfo | null;
  webhid_fallback: WebHidFallback | null;
  conflict_warning: ConflictWarning | null;
  capabilities: CapabilityManifest;
  /** Absent on older CLIs: do not assume that readable capabilities are writable. */
  writable_controls?: { polling_rates_hz: number[]; dpi: boolean };
  snapshot: DeviceSnapshot;
}

export interface ProbeReport {
  total_raw_endpoints: number;
  logical_devices: LogicalDevice[];
  active_conflicts: ConflictWarning[];
}

export interface SnifferPacket {
  timestamp: string;
  direction: 'OUT' | 'FEATURE_OUT' | 'IN';
  reportId: number;
  vid: number;
  pid: number;
  deviceName: string;
  bytes: number[];
  hex: string;
}

export interface ProfileRule {
  id: string;
  name: string;
  exe: string;
  deviceId: string;
  pollingRateHz?: number;
  dpi?: number;
  enabled: boolean;
}

export interface ProfileConfig {
  autoSwitchEnabled: boolean;
  rules: ProfileRule[];
}

export interface OmniHidApi {
  probe: (handshake?: boolean) => Promise<ProbeReport>;
  setPollingRate: (deviceId: string, rateHz: number) => Promise<{ ok: boolean; polling_rate_hz: number }>;
  setDpi: (deviceId: string, dpi: number) => Promise<{ ok: boolean; dpi: number }>;
  getProfiles: () => Promise<{ config: ProfileConfig; foregroundExe: string | null }>;
  saveProfiles: (cfg: ProfileConfig) => Promise<{ ok: boolean }>;
  saveYamlDraft: (filename: string, content: string) => Promise<{ ok: boolean; path: string }>;
  setSnifferEnabled: (enabled: boolean) => Promise<{ enabled: boolean }>;
  getWebHidDirectory: () => Promise<WebHidFallback[]>;
  openWebHidView: (opts: {
    deviceId: string;
    bounds: { x: number; y: number; width: number; height: number };
  }) => Promise<{ ok: boolean }>;
  resizeWebHidView: (bounds: { x: number; y: number; width: number; height: number }) => Promise<void>;
  closeWebHidView: () => Promise<{ ok: boolean }>;
  onProbeUpdated: (cb: (report: ProbeReport) => void) => () => void;
  onSnifferPacket: (cb: (packet: SnifferPacket) => void) => () => void;
  onForegroundApp: (cb: (exe: string | null) => void) => () => void;
  onProfileApplied: (cb: (info: { ruleId: string; ruleName: string; exe: string }) => void) => () => void;
}

declare global {
  interface Window {
    omnihid?: OmniHidApi;
  }
}
