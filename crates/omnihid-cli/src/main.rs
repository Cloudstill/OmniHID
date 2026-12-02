use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::thread;
use std::time::Duration;

use clap::{Parser, Subcommand};
use omnihid_core::platform::{
    enumerate_hid_endpoints, get_foreground_process_name, list_running_process_names,
    open_transport, start_hotplug_watcher,
};
use omnihid_core::{
    AdapterTier, DeviceDatabase, DeviceStatus, DiscoveryEngine, LeaseManager, LogicalDevice,
    StateCache, TransportError,
};
use omnihid_protocols::{
    DeclarativeDeviceSpec, Hidpp20Adapter, ProtocolAdapter, ProtocolError, ViaAdapter,
};
use serde::Serialize;

#[derive(Parser)]
#[command(
    name = "omnihid-cli",
    version,
    about = "OmniHID hardware probe, hotplug watcher, declarative driver runner, and IPC bridge"
)]
struct Cli {
    /// Path to device-db directory
    #[arg(long, default_value = "device-db")]
    db_dir: PathBuf,

    /// Path to local state cache JSON
    #[arg(long, default_value = ".omnihid/state_cache.json")]
    cache_file: PathBuf,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Discover connected HID peripherals, protocol hints, WebHID matches, and driver conflicts
    Probe {
        /// Include raw OS HID endpoint table (all interfaces, including standard mouse/keyboard)
        #[arg(long)]
        all: bool,
        /// Attempt safe read-only protocol handshakes (VIA / HID++ 2.0 / Declarative YAML)
        #[arg(long)]
        handshake: bool,
        /// Emit machine-readable JSON (used by Electron Main Process bridge)
        #[arg(long)]
        json: bool,
    },
    /// Set mouse polling rate (Hz) on a supported Tier 2 Declarative device
    SetPolling {
        #[arg(long)]
        device_id: String,
        #[arg(long)]
        rate: u16,
    },
    /// Set mouse DPI on a supported Tier 2 Declarative device
    SetDpi {
        #[arg(long)]
        device_id: String,
        #[arg(long)]
        dpi: u32,
    },
    /// Watch foreground application (.exe) changes for auto-profile switching
    WatchApp {
        #[arg(long, default_value_t = 700)]
        interval_ms: u64,
        #[arg(long)]
        json: bool,
    },
    /// Validate all device-db YAML/JSON files including DFU/Bootloader safety guardrails (for CI)
    ValidateDb,
    /// Watch live OS USB/HID hotplug events (WM_DEVICECHANGE on Windows)
    Watch {
        /// Emit newline-delimited JSON events
        #[arg(long)]
        json: bool,
    },
    /// Check running official peripheral driver background processes
    Conflicts {
        #[arg(long)]
        json: bool,
    },
}

#[derive(Serialize)]
struct ProbeReport {
    total_raw_endpoints: usize,
    logical_devices: Vec<LogicalDevice>,
    active_conflicts: Vec<omnihid_core::ConflictWarning>,
}

fn enrich_with_declarative_specs(devices: &mut [LogicalDevice], specs: &[DeclarativeDeviceSpec]) {
    for dev in devices {
        let mut matches = specs.iter().flat_map(|spec| {
            dev.endpoints
                .iter()
                .filter_map(move |ep| spec.matches_endpoint(ep).then_some((spec, ep)))
        });
        if let Some((spec, endpoint)) = matches.next() {
            // The settings commands resolve the published spec ID again. A duplicate
            // ID is ambiguous even if the other record matches a different endpoint.
            let unique_id = specs.iter().filter(|s| s.id == spec.id).count() == 1;
            if matches.next().is_some() || !unique_id {
                dev.config_endpoint = None;
                dev.adapter_tier = if dev.webhid_fallback.is_some() {
                    AdapterTier::WebhidOnly
                } else {
                    AdapterTier::Unknown
                };
                dev.protocol_hint = Some("ambiguous_declarative_match".into());
                dev.capabilities = Default::default();
                dev.writable_controls = Default::default();
                continue;
            }
            dev.config_endpoint = Some(endpoint.clone());
            dev.adapter_tier = AdapterTier::Declarative;
            dev.protocol_hint = Some(format!("declarative:{}", spec.id));
            dev.capabilities = spec.to_capability_manifest();
            dev.writable_controls = spec.writable_controls();
        }
    }
}

fn ensure_native_access(status: &DeviceStatus) -> Result<(), TransportError> {
    match status {
        DeviceStatus::ConflictLocked => Err(TransportError::ConflictLocked(
            "Close the running vendor driver before using native HID access".into(),
        )),
        DeviceStatus::LeasedWebhid => Err(TransportError::LeasedToWebHid),
        DeviceStatus::Disconnected => Err(TransportError::NotFound("Device disconnected".into())),
        DeviceStatus::Online | DeviceStatus::Sleeping => Ok(()),
    }
}

fn try_safe_handshake(
    device: &mut LogicalDevice,
    specs: &[DeclarativeDeviceSpec],
    cache: &mut StateCache,
) {
    if ensure_native_access(&device.status).is_err() {
        return;
    }
    let Some(ep) = device.config_endpoint.clone() else {
        return;
    };

    if let Some(spec_id) = device
        .protocol_hint
        .as_deref()
        .and_then(|h| h.strip_prefix("declarative:"))
    {
        if let Some(spec) = specs.iter().find(|s| s.id == spec_id) {
            match open_transport(&ep) {
                Ok(mut transport) => match spec.execute_read_battery(transport.as_mut()) {
                    Ok(bat) => {
                        device.status = DeviceStatus::Online;
                        device.snapshot.battery = Some(bat);
                        cache.update(&device.id, device.snapshot.clone());
                    }
                    Err(ProtocolError::Transport(TransportError::Timeout(_))) => {
                        device.status = DeviceStatus::Sleeping;
                    }
                    Err(_) => {}
                },
                Err(TransportError::ConflictLocked(_)) => {
                    device.status = DeviceStatus::ConflictLocked;
                }
                Err(_) => {}
            }
        }
        return;
    }

    if device.protocol_hint.as_deref() == Some("qmk_via") {
        let adapter = ViaAdapter;
        if let Ok(mut transport) = open_transport(&ep) {
            if let Ok(caps) = adapter.probe_capabilities(transport.as_mut()) {
                device.capabilities = caps;
            }
            if let Ok(kb) = adapter.read_keyboard_state(transport.as_mut()) {
                device.snapshot.keyboard = Some(kb);
                cache.update(&device.id, device.snapshot.clone());
            }
        }
    } else if device.protocol_hint.as_deref() == Some("logitech_hidpp20") {
        for dev_idx in [0xFFu8, 0x01u8] {
            let adapter = Hidpp20Adapter::for_device_index(dev_idx);
            if let Ok(mut transport) = open_transport(&ep) {
                if let Ok(caps) = adapter.probe_capabilities(transport.as_mut()) {
                    device.capabilities = caps;
                    if let Ok(bat) = adapter.read_battery(transport.as_mut()) {
                        device.snapshot.battery = Some(bat);
                    }
                    if let Ok(mouse) = adapter.read_mouse_state(transport.as_mut()) {
                        device.snapshot.mouse = Some(mouse);
                    }
                    cache.update(&device.id, device.snapshot.clone());
                    break;
                }
            }
        }
    }
}

fn foreground_event_json(exe: Option<&str>) -> serde_json::Value {
    serde_json::json!({ "exe": exe, "timestamp": chrono::Utc::now() })
}

fn main() {
    let cli = Cli::parse();
    let validating = matches!(&cli.command, Commands::ValidateDb);
    let (db, db_errors) = DeviceDatabase::load_with_diagnostics(&cli.db_dir);
    if !validating {
        for error in &db_errors {
            eprintln!("[WARN] {error}");
        }
    }
    let specs = if validating {
        Vec::new()
    } else {
        DeclarativeDeviceSpec::load_all_from_dir(cli.db_dir.join("devices"))
    };

    match cli.command {
        Commands::Probe {
            all,
            handshake,
            json,
        } => {
            let endpoints = enumerate_hid_endpoints();
            let total_raw_endpoints = endpoints.len();
            let running_procs = list_running_process_names();
            let active_conflicts = db.find_all_active_conflicts(&running_procs);
            let mut cache = StateCache::load_or_default(&cli.cache_file);
            let leases = LeaseManager::new();

            let engine = DiscoveryEngine::new(db);
            let mut devices =
                engine.build_logical_devices(endpoints, &running_procs, &cache, &leases);
            enrich_with_declarative_specs(&mut devices, &specs);

            if handshake {
                for dev in &mut devices {
                    try_safe_handshake(dev, &specs, &mut cache);
                }
                let _ = cache.save();
            }

            if json {
                let report = ProbeReport {
                    total_raw_endpoints,
                    logical_devices: devices,
                    active_conflicts,
                };
                println!("{}", serde_json::to_string_pretty(&report).unwrap());
                return;
            }

            let real_count = devices.iter().filter(|d| !d.is_system_or_virtual).count();
            println!(
                "=== OmniHID Probe ({} peripherals, {} system/virtual, {} raw HID endpoints) ===",
                real_count,
                devices.len() - real_count,
                total_raw_endpoints
            );

            if !active_conflicts.is_empty() {
                println!("\n[!] Active Official Driver Conflicts Detected:");
                for c in &active_conflicts {
                    println!(
                        "  - {} ({}) -> processes: {:?}",
                        c.driver_name, c.vendor, c.running_processes
                    );
                }
            }

            println!("\n[Peripherals]");
            for dev in devices.iter().filter(|d| !d.is_system_or_virtual) {
                print_device_line(dev);
            }

            if all {
                println!("\n[System / Virtual HID]");
                for dev in devices.iter().filter(|d| d.is_system_or_virtual) {
                    print_device_line(dev);
                }
            }
        }
        Commands::SetPolling { device_id, rate } => {
            let endpoints = enumerate_hid_endpoints();
            let running_procs = list_running_process_names();
            let mut cache = StateCache::load_or_default(&cli.cache_file);
            let leases = LeaseManager::new();
            let engine = DiscoveryEngine::new(db);
            let mut devices =
                engine.build_logical_devices(endpoints, &running_procs, &cache, &leases);
            enrich_with_declarative_specs(&mut devices, &specs);

            let Some(dev) = devices.iter_mut().find(|d| d.id == device_id) else {
                eprintln!("Device '{}' not found", device_id);
                std::process::exit(1);
            };
            if let Err(error) = ensure_native_access(&dev.status) {
                eprintln!("{error}");
                std::process::exit(1);
            }
            let Some(spec_id) = dev
                .protocol_hint
                .as_deref()
                .and_then(|h| h.strip_prefix("declarative:"))
            else {
                eprintln!("Device '{}' does not have a declarative spec", device_id);
                std::process::exit(1);
            };
            let Some(spec) = specs.iter().find(|s| s.id == spec_id) else {
                eprintln!("Spec '{}' not loaded", spec_id);
                std::process::exit(1);
            };
            let Some(ep) = dev.config_endpoint.as_ref() else {
                eprintln!("Device '{}' has no config endpoint", device_id);
                std::process::exit(1);
            };

            match open_transport(ep)
                .map_err(ProtocolError::from)
                .and_then(|mut t| spec.execute_set_polling_rate(t.as_mut(), rate))
            {
                Ok(()) => {
                    let mouse = dev.snapshot.mouse.get_or_insert_with(Default::default);
                    mouse.polling_rate_hz = Some(rate);
                    cache.update(&dev.id, dev.snapshot.clone());
                    let _ = cache.save();
                    println!(
                        "{}",
                        serde_json::json!({ "ok": true, "device_id": device_id, "polling_rate_hz": rate })
                    );
                }
                Err(err) => {
                    eprintln!("Failed to set polling rate: {}", err);
                    std::process::exit(1);
                }
            }
        }
        Commands::SetDpi { device_id, dpi } => {
            let endpoints = enumerate_hid_endpoints();
            let running_procs = list_running_process_names();
            let mut cache = StateCache::load_or_default(&cli.cache_file);
            let leases = LeaseManager::new();
            let engine = DiscoveryEngine::new(db);
            let mut devices =
                engine.build_logical_devices(endpoints, &running_procs, &cache, &leases);
            enrich_with_declarative_specs(&mut devices, &specs);

            let Some(dev) = devices.iter_mut().find(|d| d.id == device_id) else {
                eprintln!("Device '{}' not found", device_id);
                std::process::exit(1);
            };
            if let Err(error) = ensure_native_access(&dev.status) {
                eprintln!("{error}");
                std::process::exit(1);
            }
            let Some(spec_id) = dev
                .protocol_hint
                .as_deref()
                .and_then(|h| h.strip_prefix("declarative:"))
            else {
                eprintln!("Device '{}' does not have a declarative spec", device_id);
                std::process::exit(1);
            };
            let Some(spec) = specs.iter().find(|s| s.id == spec_id) else {
                eprintln!("Spec '{}' not loaded", spec_id);
                std::process::exit(1);
            };
            let Some(ep) = dev.config_endpoint.as_ref() else {
                eprintln!("Device '{}' has no config endpoint", device_id);
                std::process::exit(1);
            };

            match open_transport(ep)
                .map_err(ProtocolError::from)
                .and_then(|mut t| spec.execute_set_dpi(t.as_mut(), dpi))
            {
                Ok(()) => {
                    let mouse = dev.snapshot.mouse.get_or_insert_with(Default::default);
                    mouse.current_dpi = Some(dpi);
                    cache.update(&dev.id, dev.snapshot.clone());
                    let _ = cache.save();
                    println!(
                        "{}",
                        serde_json::json!({ "ok": true, "device_id": device_id, "dpi": dpi })
                    );
                }
                Err(err) => {
                    eprintln!("Failed to set DPI: {}", err);
                    std::process::exit(1);
                }
            }
        }
        Commands::WatchApp { interval_ms, json } => {
            let mut last_app: Option<String> = None;
            loop {
                let current = get_foreground_process_name();
                if current != last_app {
                    if json {
                        println!("{}", foreground_event_json(current.as_deref()));
                    } else if let Some(ref exe) = current {
                        println!("[FOREGROUND] {}", exe);
                    }
                    last_app = current;
                }
                thread::sleep(Duration::from_millis(interval_ms.max(250)));
            }
        }
        Commands::ValidateDb => {
            let mut errors = db_errors;
            let mut seen_ids: HashSet<String> = HashSet::new();

            // Validate every Tier 2 YAML device file (syntax + DFU safety + duplicate IDs)
            let devices_dir = cli.db_dir.join("devices");
            let mut yaml_count = 0usize;
            let mut active_specs = Vec::new();
            match fs::read_dir(&devices_dir) {
                Ok(entries) => {
                    for entry in entries {
                        let entry = match entry {
                            Ok(entry) => entry,
                            Err(error) => {
                                errors.push(format!("{}: {error}", devices_dir.display()));
                                continue;
                            }
                        };
                        let path = entry.path();
                        if path
                            .extension()
                            .and_then(|e| e.to_str())
                            .map(|e| {
                                e.eq_ignore_ascii_case("yaml") || e.eq_ignore_ascii_case("yml")
                            })
                            .unwrap_or(false)
                        {
                            yaml_count += 1;
                            match DeclarativeDeviceSpec::load_from_yaml(&path) {
                                Ok(spec) => {
                                    if !seen_ids.insert(spec.id.clone()) {
                                        errors.push(format!(
                                            "{}: duplicate device id '{}'",
                                            path.display(),
                                            spec.id
                                        ));
                                    }
                                    if spec.match_rules.is_empty() {
                                        errors.push(format!(
                                            "{}: must define at least one match_rules entry",
                                            path.display()
                                        ));
                                    }
                                    active_specs.push((path, spec));
                                }
                                Err(e) => {
                                    errors.push(format!("{}: {}", path.display(), e));
                                }
                            }
                        }
                    }
                }
                Err(error) => errors.push(format!("{}: {error}", devices_dir.display())),
            }

            // Report a stable pair of source files. Rules in a single file may
            // describe multiple endpoints without declaring competing adapters.
            active_specs.sort_by(|left, right| left.0.cmp(&right.0));
            for (i, (left_path, left)) in active_specs.iter().enumerate() {
                for (right_path, right) in &active_specs[i + 1..] {
                    for left_rule in &left.match_rules {
                        if right.match_rules.iter().any(|r| left_rule.overlaps(r)) {
                            errors.push(format!(
                                "{} ({}) and {} ({}): overlapping match rules for {:04X}:{:04X}",
                                left_path.display(), left.id, right_path.display(), right.id,
                                left_rule.vid, left_rule.pid
                            ));
                            break;
                        }
                    }
                }
            }

            if errors.is_empty() {
                println!(
                    "OK: Validated {} declarative YAML device specs, {} conflict rules, {} WebHID directory entries.",
                    yaml_count,
                    db.conflict_rules.len(),
                    db.webhid_entries.len()
                );
            } else {
                for err in &errors {
                    eprintln!("[ERROR] {}", err);
                }
                std::process::exit(1);
            }
        }
        Commands::Watch { json } => match start_hotplug_watcher() {
            Ok(rx) => {
                if !json {
                    eprintln!("Watching Windows HID hotplug events (Ctrl+C to stop)...");
                }
                while let Ok(evt) = rx.recv() {
                    if json {
                        println!("{}", serde_json::to_string(&evt).unwrap());
                    } else {
                        println!("[HOTPLUG] {:?}", evt);
                    }
                }
            }
            Err(e) => {
                eprintln!("Failed to start hotplug watcher: {}", e);
                std::process::exit(1);
            }
        },
        Commands::Conflicts { json } => {
            let procs = list_running_process_names();
            let active = db.find_all_active_conflicts(&procs);
            if json {
                println!("{}", serde_json::to_string_pretty(&active).unwrap());
            } else if active.is_empty() {
                println!("No known conflicting peripheral driver processes running.");
            } else {
                for c in active {
                    println!(
                        "{} ({}): {:?}",
                        c.driver_name, c.vendor, c.running_processes
                    );
                    println!("  -> {}", c.advice);
                }
            }
        }
    }
}

fn print_device_line(dev: &LogicalDevice) {
    let cfg = dev
        .config_endpoint
        .as_ref()
        .map(|e| {
            format!(
                "UP=0x{:04X} U=0x{:04X} IF={:?} In={} Out={} Feat={}",
                e.usage_page,
                e.usage,
                e.interface_number,
                e.input_report_len,
                e.output_report_len,
                e.feature_report_len
            )
        })
        .unwrap_or_else(|| "none".to_string());

    let webhid = dev
        .webhid_fallback
        .as_ref()
        .map(|w| format!("{} ({})", w.label, w.url))
        .unwrap_or_else(|| "-".to_string());

    println!(
        "• {} [{}] {:04X}:{:04X} | {:?} | {:?} | status={:?} | tier={:?} | proto={:?}",
        dev.name,
        dev.vendor,
        dev.vid,
        dev.pid,
        dev.category,
        dev.connection,
        dev.status,
        dev.adapter_tier,
        dev.protocol_hint
    );
    println!(
        "    endpoints={} | config_ch={} | webhid={}",
        dev.endpoints.len(),
        cfg,
        webhid
    );
    if let Some(bat) = &dev.snapshot.battery {
        let mv = bat
            .voltage_mv
            .map(|v| format!(", {}mV", v))
            .unwrap_or_default();
        println!(
            "    battery: {}% (charging={}{})",
            bat.level_percent, bat.charging, mv
        );
    }
    if let Some(warn) = &dev.conflict_warning {
        println!("    [CONFLICT] {}: {}", warn.driver_name, warn.advice);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_device() -> LogicalDevice {
        let ep = omnihid_core::HidEndpointInfo {
            path: "in-memory endpoint".into(),
            vid: 0x373b,
            pid: 0x11d8,
            version_number: 0,
            usage_page: 0xff02,
            usage: 2,
            interface_number: None,
            input_report_len: 0,
            output_report_len: 0,
            feature_report_len: 0,
            manufacturer: None,
            product: None,
            serial_number: None,
        };
        DiscoveryEngine::new(DeviceDatabase::default())
            .build_logical_devices(
                vec![ep],
                &HashSet::new(),
                &StateCache::default(),
                &LeaseManager::new(),
            )
            .pop()
            .unwrap()
    }

    fn test_spec() -> DeclarativeDeviceSpec {
        DeclarativeDeviceSpec::load_from_yaml(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../device-db/devices/atk-compx-8k.yaml"),
        )
        .unwrap()
    }

    fn assert_no_native_access(dev: &LogicalDevice) {
        assert_eq!(
            dev.protocol_hint.as_deref(),
            Some("ambiguous_declarative_match")
        );
        assert!(dev.config_endpoint.is_none());
        assert_eq!(dev.writable_controls, Default::default());
        assert_eq!(dev.capabilities, Default::default());
    }

    #[test]
    fn only_a_unique_spec_and_endpoint_can_enable_native_controls() {
        let atk = test_spec();
        let mut other = atk.clone();
        other.id = "alternative".into();
        let mut dev = test_device();
        enrich_with_declarative_specs(
            std::slice::from_mut(&mut dev),
            std::slice::from_ref(&atk),
        );
        assert!(dev.writable_controls.dpi && dev.config_endpoint.is_some());
        for ordered in [[&atk, &other], [&other, &atk]] {
            let specs = ordered.map(Clone::clone);
            enrich_with_declarative_specs(std::slice::from_mut(&mut dev), &specs);
            assert_no_native_access(&dev);
        }

        let mut duplicate_id = atk.clone();
        duplicate_id.match_rules.clear(); // Cannot match this device, but shares its lookup key.
        enrich_with_declarative_specs(
            std::slice::from_mut(&mut dev),
            &[duplicate_id, atk.clone()],
        );
        assert_no_native_access(&dev);

        let mut second = dev.endpoints[0].clone();
        second.path = "other interface".into();
        dev.endpoints.push(second);
        enrich_with_declarative_specs(std::slice::from_mut(&mut dev), &[atk]);
        assert_no_native_access(&dev);
    }

    #[test]
    fn shipped_db_keeps_disputed_fingerprint_in_discovery_only() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../device-db");
        let specs = DeclarativeDeviceSpec::load_all_from_dir(dir.join("devices"));
        assert!(!specs.iter().any(|s| s.id == "example-paw3395-public"));
        let engine = DiscoveryEngine::new(DeviceDatabase::load_from_dir(&dir));
        for (vid, pid, writable) in [(0x3554, 0xfa09, false), (0x373b, 0x11d8, true)] {
            let mut ep = test_device().endpoints.remove(0);
            ep.vid = vid;
            ep.pid = pid;
            let mut devices = engine.build_logical_devices(
                vec![ep],
                &HashSet::new(),
                &StateCache::default(),
                &LeaseManager::new(),
            );
            enrich_with_declarative_specs(&mut devices, &specs);
            let device = &devices[0];
            assert_eq!(device.writable_controls.dpi, writable);
            assert_eq!(
                device.writable_controls.polling_rates_hz.contains(&8000),
                writable
            );
            if writable {
                assert_eq!(
                    device.protocol_hint.as_deref(),
                    Some("declarative:atk-compx-8k-wireless")
                );
            } else {
                assert_eq!(device.adapter_tier, AdapterTier::WebhidOnly);
                assert!(device.webhid_fallback.is_some());
                assert_eq!(device.writable_controls, Default::default());
            }
        }
    }

    #[test]
    fn foreground_watcher_reports_loss_as_explicit_null() {
        assert_eq!(foreground_event_json(Some("game.exe"))["exe"], "game.exe");
        let lost = foreground_event_json(None);
        assert!(lost.as_object().unwrap().contains_key("exe"));
        assert!(lost["exe"].is_null());
    }

    #[test]
    fn native_access_rejects_conflicts_and_leases_but_can_wake_sleeping_devices() {
        for status in [DeviceStatus::Online, DeviceStatus::Sleeping] {
            assert!(ensure_native_access(&status).is_ok());
        }
        assert!(matches!(
            ensure_native_access(&DeviceStatus::ConflictLocked),
            Err(TransportError::ConflictLocked(_))
        ));
        assert!(matches!(
            ensure_native_access(&DeviceStatus::LeasedWebhid),
            Err(TransportError::LeasedToWebHid)
        ));
        assert!(matches!(
            ensure_native_access(&DeviceStatus::Disconnected),
            Err(TransportError::NotFound(_))
        ));
    }
}
