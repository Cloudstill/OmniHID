use std::collections::HashMap;
use std::fs;
use std::path::Path;

use chrono::Utc;
use omnihid_core::{
    BatteryCapability, BatteryReading, CapabilityManifest, HidEndpointInfo, HidTransport,
    MouseCapability, WritableControls,
};
use serde::Deserialize;

use crate::adapter::{ProtocolError, ProtocolResult};

/// Known dangerous DFU / Bootloader / Firmware Flash command keywords
/// strictly blocked by OmniHID's safety validator.
const FORBIDDEN_KEYWORDS: &[&str] = &[
    "bootloader",
    "dfu",
    "firmware",
    "flash",
    "ota",
    "erase_rom",
    "write_rom",
];

#[derive(Debug, Clone, Deserialize)]
pub struct DeclarativeDeviceSpec {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub category: String,
    #[serde(default, alias = "match")]
    pub match_rules: Vec<MatchRule>,
    #[serde(default)]
    pub capabilities: Option<DeclarativeCapabilities>,
    pub protocol: DeclarativeProtocol,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeclarativeCapabilities {
    pub battery: Option<DeclarativeBatteryCap>,
    pub mouse: Option<DeclarativeMouseCap>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeclarativeBatteryCap {
    #[serde(default)]
    pub readable: bool,
    #[serde(default)]
    pub has_charging_state: bool,
    #[serde(default)]
    pub has_voltage: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeclarativeMouseCap {
    pub dpi_min: u32,
    pub dpi_max: u32,
    pub dpi_step: u32,
    pub max_stages: u8,
    #[serde(default)]
    pub polling_rates_hz: Vec<u16>,
    #[serde(default)]
    pub lod_mm: Vec<u8>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MatchRule {
    pub vid: u16,
    pub pid: u16,
    pub usage_page: Option<u16>,
    pub usage: Option<u16>,
}

impl MatchRule {
    /// The same concrete endpoint could satisfy both selectors. Unspecified
    /// usage fields are wildcards, not separate protocol identities.
    pub fn overlaps(&self, other: &Self) -> bool {
        fn compatible(a: Option<u16>, b: Option<u16>) -> bool {
            a.is_none() || b.is_none() || a == b
        }
        self.vid == other.vid
            && self.pid == other.pid
            && compatible(self.usage_page, other.usage_page)
            && compatible(self.usage, other.usage)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeclarativeProtocol {
    #[serde(rename = "type")]
    pub kind: String,
    pub report_id: Option<u8>,
    pub report_size: usize,
    pub checksum: Option<String>,
    pub commands: HashMap<String, CommandSpec>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum TemplateByte {
    Literal(u8),
    Placeholder(String),
}

#[derive(Debug, Clone, Deserialize)]
pub struct CommandSpec {
    pub request: Option<Vec<u8>>,
    pub request_template: Option<Vec<TemplateByte>>,
    #[serde(default)]
    pub enum_map: HashMap<String, u8>,
    pub response: Option<ResponseSpec>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResponseSpec {
    #[serde(default)]
    pub match_prefix: Vec<u8>,
    #[serde(default)]
    pub fields: HashMap<String, FieldSpec>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FieldSpec {
    pub offset: usize,
    #[serde(rename = "type")]
    pub field_type: String,
    pub clamp_min: Option<u8>,
    pub clamp_max: Option<u8>,
}

impl DeclarativeDeviceSpec {
    pub fn load_from_yaml(path: impl AsRef<Path>) -> ProtocolResult<Self> {
        let raw = fs::read_to_string(path)
            .map_err(|e| ProtocolError::InvalidResponse(format!("YAML read error: {}", e)))?;
        let spec: Self = serde_yaml::from_str(&raw)
            .map_err(|e| ProtocolError::InvalidResponse(format!("YAML parse error: {}", e)))?;
        spec.validate_safety()?;
        Ok(spec)
    }

    /// Loads all valid & safe declarative device YAML specs from `device-db/devices/`.
    pub fn load_all_from_dir(devices_dir: impl AsRef<Path>) -> Vec<Self> {
        let mut specs = Vec::new();
        let Ok(entries) = fs::read_dir(devices_dir) else {
            return specs;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("yaml") || e.eq_ignore_ascii_case("yml"))
                .unwrap_or(false)
            {
                if let Ok(spec) = Self::load_from_yaml(&path) {
                    specs.push(spec);
                }
            }
        }
        specs
    }

    pub fn matches_endpoint(&self, ep: &HidEndpointInfo) -> bool {
        self.match_rules.iter().any(|r| {
            r.vid == ep.vid
                && r.pid == ep.pid
                && r.usage_page.map_or(true, |up| up == ep.usage_page)
                && r.usage.map_or(true, |u| u == ep.usage)
        })
    }

    pub fn find_matching_endpoint<'a>(
        &self,
        endpoints: &'a [HidEndpointInfo],
    ) -> Option<&'a HidEndpointInfo> {
        endpoints.iter().find(|ep| self.matches_endpoint(ep))
    }

    pub fn to_capability_manifest(&self) -> CapabilityManifest {
        let Some(caps) = &self.capabilities else {
            return CapabilityManifest::default();
        };
        CapabilityManifest {
            battery: caps.battery.as_ref().map(|b| BatteryCapability {
                readable: b.readable,
                has_charging_state: b.has_charging_state,
                has_voltage: b.has_voltage,
            }),
            mouse: caps.mouse.as_ref().map(|m| MouseCapability {
                dpi_min: m.dpi_min,
                dpi_max: m.dpi_max,
                dpi_step: m.dpi_step,
                max_stages: m.max_stages,
                polling_rates_hz: m.polling_rates_hz.clone(),
                lod_mm: m.lod_mm.clone(),
            }),
            keyboard: None,
        }
    }

    /// Static guardrail ensuring community-contributed declarative specs never embed
    /// firmware flashing or bootloader-entry commands.
    pub fn validate_safety(&self) -> ProtocolResult<()> {
        for cmd_name in self.protocol.commands.keys() {
            let lower = cmd_name.to_lowercase();
            for forbidden in FORBIDDEN_KEYWORDS {
                if lower.contains(forbidden) {
                    return Err(ProtocolError::BlockedUnsafeCommand(format!(
                        "Command '{}' violates OTA/DFU safety policy",
                        cmd_name
                    )));
                }
            }
        }
        let capacity = self.payload_capacity()?;
        for (name, command) in &self.protocol.commands {
            let request_len = command.request.as_ref().map_or(0, Vec::len);
            let template_len = command.request_template.as_ref().map_or(0, Vec::len);
            if request_len.max(template_len) > capacity {
                return Err(ProtocolError::InvalidResponse(format!(
                    "Command '{name}' exceeds report payload capacity {capacity}"
                )));
            }
        }
        Ok(())
    }

    fn payload_capacity(&self) -> ProtocolResult<usize> {
        let size = self.protocol.report_size;
        if !(1..=1024).contains(&size) {
            return Err(ProtocolError::InvalidResponse(format!(
                "Invalid report_size {size}"
            )));
        }
        match self.protocol.checksum.as_deref() {
            None => Ok(size),
            Some("xor_last_byte" | "sum8_neg_last") => Ok(size - 1),
            Some(other) => Err(ProtocolError::InvalidResponse(format!(
                "Unsupported checksum '{other}'"
            ))),
        }
    }

    fn build_packet(&self, payload: &[u8]) -> ProtocolResult<Vec<u8>> {
        let capacity = self.payload_capacity()?;
        if payload.len() > capacity {
            return Err(ProtocolError::InvalidResponse(format!(
                "Payload exceeds report capacity {capacity}"
            )));
        }
        let mut buf = vec![0u8; self.protocol.report_size];
        buf[..payload.len()].copy_from_slice(payload);

        match self.protocol.checksum.as_deref() {
            Some("xor_last_byte") => {
                buf[capacity] = buf[..capacity].iter().fold(0u8, |acc, &b| acc ^ b);
            }
            Some("sum8_neg_last") => {
                let sum = buf[..capacity]
                    .iter()
                    .fold(0u8, |acc, &b| acc.wrapping_add(b));
                buf[capacity] = 0x55u8.wrapping_sub(sum);
            }
            _ => {}
        }
        Ok(buf)
    }

    fn write_packet(transport: &mut dyn HidTransport, packet: &[u8]) -> ProtocolResult<()> {
        let written = transport.write_report(packet)?;
        if written != packet.len() {
            return Err(ProtocolError::InvalidResponse(format!(
                "Incomplete HID report write: {written}/{} bytes",
                packet.len()
            )));
        }
        Ok(())
    }

    pub fn encode_template_command(
        &self,
        cmd_name: &str,
        value_key: &str,
    ) -> ProtocolResult<Vec<u8>> {
        let cmd = self
            .protocol
            .commands
            .get(cmd_name)
            .ok_or_else(|| ProtocolError::Unsupported(cmd_name.to_string()))?;
        let mapped = *cmd.enum_map.get(value_key).ok_or_else(|| {
            ProtocolError::Unsupported(format!(
                "{} value '{}' not in enum_map",
                cmd_name, value_key
            ))
        })?;
        let template = cmd.request_template.as_ref().ok_or_else(|| {
            ProtocolError::InvalidResponse(format!("{} missing request_template", cmd_name))
        })?;

        let mut payload = Vec::with_capacity(template.len());
        for item in template {
            match item {
                TemplateByte::Literal(b) => payload.push(*b),
                TemplateByte::Placeholder(ph) if ph == "${value}" => payload.push(mapped),
                TemplateByte::Placeholder(other) => {
                    return Err(ProtocolError::InvalidResponse(format!(
                        "Unsupported template placeholder '{}'",
                        other
                    )));
                }
            }
        }
        self.build_packet(&payload)
    }

    /// Report only settings the active writer can encode. A YAML mouse capability alone
    /// is not a promise that a setter exists (e.g. the bundled PAW3395 template).
    pub fn writable_controls(&self) -> WritableControls {
        let Some(mouse) = self.capabilities.as_ref().and_then(|c| c.mouse.as_ref()) else {
            return WritableControls::default();
        };
        let uses = |command: &str, variable: &str| {
            self.protocol.commands.get(command)
                .and_then(|c| c.request_template.as_ref()).is_some_and(|template| {
                    template.iter().any(|b| matches!(b, TemplateByte::Placeholder(v) if v == variable))
                })
        };
        let mut rates = Vec::new();
        if uses("set_polling_rate", "${value}") {
            for &hz in &mouse.polling_rates_hz {
                if hz > 0 && !rates.contains(&hz)
                    && self.encode_template_command("set_polling_rate", &hz.to_string()).is_ok()
                {
                    rates.push(hz);
                }
            }
        }
        let valid_range = mouse.dpi_step > 0 && mouse.dpi_min > 0 && mouse.dpi_min <= mouse.dpi_max;
        let byte_pair = uses("set_dpi", "${dpi_hi}") && uses("set_dpi", "${dpi_lo}") && mouse.dpi_max <= u16::MAX as u32;
        let step_byte = valid_range && uses("set_dpi", "${dpi_step}") && mouse.dpi_min % mouse.dpi_step == 0
            && mouse.dpi_max / mouse.dpi_step <= 256;
        WritableControls {
            polling_rates_hz: rates,
            dpi: valid_range && (byte_pair || step_byte) && self.encode_dpi(mouse.dpi_min).is_ok(),
        }
    }

    pub fn execute_set_polling_rate(
        &self,
        transport: &mut dyn HidTransport,
        rate_hz: u16,
    ) -> ProtocolResult<()> {
        let packet = self.encode_template_command("set_polling_rate", &rate_hz.to_string())?;
        Self::write_packet(transport, &packet)
    }

    /// Encodes and sends a `set_dpi` command using `${dpi_hi}`, `${dpi_lo}`, or `${dpi_step}` placeholders.
    pub fn execute_set_dpi(
        &self,
        transport: &mut dyn HidTransport,
        dpi: u32,
    ) -> ProtocolResult<()> {
        let packet = self.encode_dpi(dpi)?;
        Self::write_packet(transport, &packet)
    }

    fn encode_dpi(&self, dpi: u32) -> ProtocolResult<Vec<u8>> {
        let (min_dpi, max_dpi, step) = self
            .capabilities
            .as_ref()
            .and_then(|c| c.mouse.as_ref())
            .map(|m| (m.dpi_min, m.dpi_max, m.dpi_step.max(1)))
            .unwrap_or((100, 26000, 50));

        if dpi < min_dpi || dpi > max_dpi {
            return Err(ProtocolError::Unsupported(format!(
                "DPI {} out of supported range {}..={}",
                dpi, min_dpi, max_dpi
            )));
        }

        let cmd = self
            .protocol
            .commands
            .get("set_dpi")
            .ok_or_else(|| ProtocolError::Unsupported("set_dpi".to_string()))?;
        let template = cmd.request_template.as_ref().ok_or_else(|| {
            ProtocolError::InvalidResponse("set_dpi missing request_template".to_string())
        })?;

        let dpi_u16 = (dpi.min(u16::MAX as u32)) as u16;
        let [dpi_hi, dpi_lo] = dpi_u16.to_be_bytes();
        let dpi_step = ((dpi / step).saturating_sub(1)).min(255) as u8;

        let mut payload = Vec::with_capacity(template.len());
        for item in template {
            match item {
                TemplateByte::Literal(b) => payload.push(*b),
                TemplateByte::Placeholder(ph) if ph == "${dpi_hi}" => payload.push(dpi_hi),
                TemplateByte::Placeholder(ph) if ph == "${dpi_lo}" => payload.push(dpi_lo),
                TemplateByte::Placeholder(ph) if ph == "${dpi_step}" => payload.push(dpi_step),
                TemplateByte::Placeholder(other) => {
                    return Err(ProtocolError::InvalidResponse(format!(
                        "Unsupported set_dpi placeholder '{}'",
                        other
                    )));
                }
            }
        }

        self.build_packet(&payload)
    }

    pub fn execute_read_battery(
        &self,
        transport: &mut dyn HidTransport,
    ) -> ProtocolResult<BatteryReading> {
        let cmd = self
            .protocol
            .commands
            .get("read_battery")
            .ok_or_else(|| ProtocolError::Unsupported("read_battery".to_string()))?;
        let req_bytes = cmd
            .request
            .as_ref()
            .ok_or_else(|| ProtocolError::InvalidResponse("missing request bytes".to_string()))?;

        let resp_spec = cmd
            .response
            .as_ref()
            .ok_or_else(|| ProtocolError::InvalidResponse("missing response spec".to_string()))?;

        let packet = self.build_packet(req_bytes)?;
        Self::write_packet(transport, &packet)?;

        // Read up to 4 reports in case passive input reports arrive first.
        let mut resp = vec![0u8; self.protocol.report_size.max(64)];
        for _ in 0..4 {
            let n = transport.read_report_timeout(&mut resp, 450)?;
            let resp_slice = resp.get(..n).ok_or_else(|| {
                ProtocolError::InvalidResponse("HID report length exceeded buffer".into())
            })?;

            if !resp_spec.match_prefix.is_empty()
                && !resp_slice.starts_with(&resp_spec.match_prefix)
            {
                continue;
            }

            let level = resp_spec
                .fields
                .get("level")
                .and_then(|f| {
                    resp_slice.get(f.offset).copied().map(|v| {
                        let min = f.clamp_min.unwrap_or(0);
                        let max = f.clamp_max.unwrap_or(100);
                        v.clamp(min, max)
                    })
                })
                .ok_or_else(|| {
                    ProtocolError::InvalidResponse("missing battery level".to_string())
                })?;

            let charging = resp_spec
                .fields
                .get("charging")
                .and_then(|f| resp_slice.get(f.offset).copied())
                .map(|v| v != 0)
                .unwrap_or(false);

            let voltage_mv = match (
                resp_spec
                    .fields
                    .get("voltage_hi")
                    .and_then(|f| resp_slice.get(f.offset).copied()),
                resp_spec
                    .fields
                    .get("voltage_lo")
                    .and_then(|f| resp_slice.get(f.offset).copied()),
            ) {
                (Some(hi), Some(lo)) => {
                    let mv = u16::from_be_bytes([hi, lo]);
                    if (2500..=5000).contains(&mv) {
                        Some(mv)
                    } else {
                        None
                    }
                }
                _ => None,
            };

            return Ok(BatteryReading {
                level_percent: level,
                charging,
                voltage_mv,
                updated_at: Utc::now(),
            });
        }

        Err(ProtocolError::InvalidResponse(
            "Declarative response prefix mismatch".to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omnihid_core::MockHidTransport;

    #[test]
    fn writable_controls_follow_commands_not_only_mouse_capabilities() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../device-db/devices");
        let template = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../docs/examples/example-paw3395.yaml");
        let spec = DeclarativeDeviceSpec::load_from_yaml(template).unwrap();
        assert!(spec.to_capability_manifest().mouse.unwrap().dpi_max > 0);
        let controls = spec.writable_controls();
        assert!(!controls.dpi);
        assert!(controls.polling_rates_hz.contains(&4000));
        let mut full = DeclarativeDeviceSpec::load_from_yaml(dir.join("atk-compx-8k.yaml")).unwrap();
        assert!(full.writable_controls().dpi);
        full.protocol.commands.get_mut("set_polling_rate").unwrap().enum_map.remove("1000");
        assert!(!full.writable_controls().polling_rates_hz.contains(&1000));
        full.protocol.commands.get_mut("set_dpi").unwrap().request_template = None;
        assert!(!full.writable_controls().dpi);
    }

    #[test]
    fn reserves_checksum_space_without_truncating_commands() {
        let mut spec: DeclarativeDeviceSpec = serde_yaml::from_str(
            r#"
schema_version: 1
id: example
name: Example
vendor: Vendor
category: mouse
protocol:
  type: declarative_hid_v1
  report_size: 3
  checksum: xor_last_byte
  commands:
    read_battery:
      request: [8, 1]
"#,
        )
        .unwrap();
        assert!(spec.validate_safety().is_ok());
        assert_eq!(spec.build_packet(&[8, 1]).unwrap(), [8, 1, 9]);
        assert!(spec.build_packet(&[8, 1, 0]).is_err());

        spec.protocol.report_size = 2;
        assert!(spec.validate_safety().is_err());
        spec.protocol.checksum = Some("typo".into());
        assert!(spec.build_packet(&[]).is_err());
    }

    #[test]
    fn blocks_dfu_commands_and_executes_safe_battery_and_polling_write() {
        let unsafe_yaml = r#"
schema_version: 1
id: "bad-device"
name: "Bad"
vendor: "X"
category: "mouse"
protocol:
  type: "declarative_hid_v1"
  report_size: 17
  commands:
    enter_bootloader:
      request: [0x08, 0xFF]
"#;
        let bad: DeclarativeDeviceSpec = serde_yaml::from_str(unsafe_yaml).unwrap();
        assert!(matches!(
            bad.validate_safety(),
            Err(ProtocolError::BlockedUnsafeCommand(_))
        ));

        let safe_yaml = r#"
schema_version: 1
id: "safe-mouse"
name: "Safe 3395"
vendor: "Generic"
category: "mouse"
protocol:
  type: "declarative_hid_v1"
  report_size: 17
  checksum: "xor_last_byte"
  commands:
    read_battery:
      request: [0x08, 0x04]
      response:
        match_prefix: [0x08, 0x04]
        fields:
          level: { offset: 6, type: "u8", clamp_min: 0, clamp_max: 100 }
          charging: { offset: 7, type: "bool" }
    set_polling_rate:
      enum_map:
        "1000": 0x01
        "4000": 0x20
      request_template: [0x08, 0x07, "${value}"]
    set_dpi:
      request_template: [0x08, 0x07, 0x0C, "${dpi_hi}", "${dpi_lo}"]
"#;
        let spec: DeclarativeDeviceSpec = serde_yaml::from_str(safe_yaml).unwrap();
        spec.validate_safety().unwrap();

        let ep = HidEndpointInfo {
            path: "mock://3395".to_string(),
            vid: 0x3554,
            pid: 0xFA09,
            version_number: 1,
            usage_page: 0xFF02,
            usage: 0x0002,
            interface_number: Some(1),
            input_report_len: 17,
            output_report_len: 17,
            feature_report_len: 0,
            manufacturer: None,
            product: None,
            serial_number: None,
        };
        let mut mock = MockHidTransport::new(ep);
        let mut reply = vec![0u8; 17];
        reply[0] = 0x08;
        reply[1] = 0x04;
        reply[6] = 67;
        reply[7] = 1;
        mock.push_read_response(reply);

        let reading = spec.execute_read_battery(&mut mock).unwrap();
        assert_eq!(reading.level_percent, 67);
        assert!(reading.charging);
        assert_eq!(mock.written_reports[0][16], 0x08 ^ 0x04);

        spec.execute_set_polling_rate(&mut mock, 4000).unwrap();
        assert_eq!(mock.written_reports[1][2], 0x20);
        assert_eq!(mock.written_reports[1][16], 0x08 ^ 0x07 ^ 0x20);

        spec.execute_set_dpi(&mut mock, 1600).unwrap();
        // 1600 = 0x0640
        assert_eq!(mock.written_reports[2][3], 0x06);
        assert_eq!(mock.written_reports[2][4], 0x40);
        assert_eq!(
            mock.written_reports[2][16],
            0x08 ^ 0x07 ^ 0x0C ^ 0x06 ^ 0x40
        );
    }
}
