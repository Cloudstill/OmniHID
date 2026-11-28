use chrono::Utc;
use omnihid_core::{
    BatteryCapability, BatteryReading, CapabilityManifest, HidEndpointInfo, HidTransport,
    MouseCapability, MouseState,
};

use crate::adapter::{ProtocolAdapter, ProtocolError, ProtocolResult};

const LOGITECH_VID: u16 = 0x046D;
const HIDPP_USAGE_PAGE: u16 = 0xFF00;
const REPORT_ID_LONG: u8 = 0x11;
const SW_ID: u8 = 0x0A; // OmniHID software tag in lower nibble

// Standard HID++ 2.0 Feature IDs
const FEATURE_ROOT: u16 = 0x0000;
const FEATURE_BATTERY_STATUS: u16 = 0x1000;
const FEATURE_UNIFIED_BATTERY: u16 = 0x1004;
const FEATURE_ADJUSTABLE_DPI: u16 = 0x2201;

/// Clean-room Logitech HID++ 2.0 protocol adapter supporting Feature Discovery,
/// Unified Battery (0x1004), Legacy Battery (0x1000), and Adjustable DPI (0x2201).
pub struct Hidpp20Adapter {
    pub device_index: u8,
}

impl Default for Hidpp20Adapter {
    fn default() -> Self {
        // 0xFF = direct USB/BLE device, 0x01..0x06 = receiver slot
        Self { device_index: 0xFF }
    }
}

impl Hidpp20Adapter {
    pub fn for_device_index(device_index: u8) -> Self {
        Self { device_index }
    }

    /// Sends a 20-byte HID++ 2.0 Long Report and waits for the matching reply.
    pub fn request_long(
        &self,
        transport: &mut dyn HidTransport,
        feature_index: u8,
        function_id: u8,
        params: &[u8],
    ) -> ProtocolResult<[u8; 20]> {
        let mut req = [0u8; 20];
        req[0] = REPORT_ID_LONG;
        req[1] = self.device_index;
        req[2] = feature_index;
        req[3] = ((function_id & 0x0F) << 4) | (SW_ID & 0x0F);
        let n = params.len().min(16);
        req[4..4 + n].copy_from_slice(&params[..n]);

        transport.write_report(&req)?;

        // Read up to 4 frames to skip unrelated passive HID++ notifications
        for _ in 0..4 {
            let mut resp = [0u8; 20];
            let read = transport.read_report_timeout(&mut resp, 450)?;
            if read < 7 {
                continue;
            }
            if resp[1] != self.device_index {
                continue;
            }
            // Check for HID++ 2.0 error frame (feature_index == 0xFF)
            if resp[2] == 0xFF && resp[3] == feature_index {
                let err_code = resp[5];
                return Err(ProtocolError::InvalidResponse(format!(
                    "HID++ 2.0 error code 0x{:02X} on feature idx 0x{:02X}",
                    err_code, feature_index
                )));
            }
            if resp[2] == feature_index && (resp[3] & 0x0F) == SW_ID {
                return Ok(resp);
            }
        }

        Err(ProtocolError::InvalidResponse(
            "No matching HID++ 2.0 response received".to_string(),
        ))
    }

    /// Queries Root feature (index 0x00, fn 0x00) to map a 16-bit Feature ID -> 8-bit Feature Index.
    pub fn resolve_feature_index(
        &self,
        transport: &mut dyn HidTransport,
        feature_id: u16,
    ) -> ProtocolResult<Option<u8>> {
        if feature_id == FEATURE_ROOT {
            return Ok(Some(0x00));
        }
        let [hi, lo] = feature_id.to_be_bytes();
        let resp = self.request_long(transport, 0x00, 0x00, &[hi, lo])?;
        let idx = resp[4];
        if idx == 0 {
            Ok(None)
        } else {
            Ok(Some(idx))
        }
    }

    fn read_unified_battery(
        &self,
        transport: &mut dyn HidTransport,
        feature_idx: u8,
    ) -> ProtocolResult<BatteryReading> {
        // Unified Battery (0x1004) fn 1 = get_status -> resp[4]=soc%, resp[6]=charging status
        let resp = self.request_long(transport, feature_idx, 0x01, &[])?;
        let level_percent = resp[4].min(100);
        let charge_state = resp[6];
        let charging = matches!(charge_state, 1..=3);
        Ok(BatteryReading {
            level_percent,
            charging,
            voltage_mv: None,
            updated_at: Utc::now(),
        })
    }

    fn read_legacy_battery(
        &self,
        transport: &mut dyn HidTransport,
        feature_idx: u8,
    ) -> ProtocolResult<BatteryReading> {
        // Battery Status (0x1000) fn 0 = get_battery_level_status
        let resp = self.request_long(transport, feature_idx, 0x00, &[])?;
        let level_percent = resp[4].min(100);
        let status = resp[6];
        let charging = matches!(status, 1..=3);
        Ok(BatteryReading {
            level_percent,
            charging,
            voltage_mv: None,
            updated_at: Utc::now(),
        })
    }
}

impl ProtocolAdapter for Hidpp20Adapter {
    fn id(&self) -> &'static str {
        "logitech_hidpp20"
    }

    fn matches(&self, endpoint: &HidEndpointInfo) -> bool {
        endpoint.vid == LOGITECH_VID && endpoint.usage_page == HIDPP_USAGE_PAGE
    }

    fn probe_capabilities(
        &self,
        transport: &mut dyn HidTransport,
    ) -> ProtocolResult<CapabilityManifest> {
        let has_unified_bat = self
            .resolve_feature_index(transport, FEATURE_UNIFIED_BATTERY)?
            .is_some();
        let has_legacy_bat = if has_unified_bat {
            false
        } else {
            self.resolve_feature_index(transport, FEATURE_BATTERY_STATUS)?
                .is_some()
        };
        let has_dpi = self
            .resolve_feature_index(transport, FEATURE_ADJUSTABLE_DPI)?
            .is_some();

        Ok(CapabilityManifest {
            battery: if has_unified_bat || has_legacy_bat {
                Some(BatteryCapability {
                    readable: true,
                    has_charging_state: true,
                    has_voltage: false,
                })
            } else {
                None
            },
            mouse: if has_dpi {
                Some(MouseCapability {
                    dpi_min: 100,
                    dpi_max: 32000,
                    dpi_step: 50,
                    max_stages: 5,
                    polling_rates_hz: vec![125, 250, 500, 1000],
                    lod_mm: vec![],
                })
            } else {
                None
            },
            keyboard: None,
        })
    }

    fn read_battery(&self, transport: &mut dyn HidTransport) -> ProtocolResult<BatteryReading> {
        if let Some(idx) = self.resolve_feature_index(transport, FEATURE_UNIFIED_BATTERY)? {
            return self.read_unified_battery(transport, idx);
        }
        if let Some(idx) = self.resolve_feature_index(transport, FEATURE_BATTERY_STATUS)? {
            return self.read_legacy_battery(transport, idx);
        }
        Err(ProtocolError::Unsupported("hidpp_battery".to_string()))
    }

    fn read_mouse_state(&self, transport: &mut dyn HidTransport) -> ProtocolResult<MouseState> {
        let Some(dpi_idx) = self.resolve_feature_index(transport, FEATURE_ADJUSTABLE_DPI)? else {
            return Err(ProtocolError::Unsupported("adjustable_dpi".to_string()));
        };
        // Adjustable DPI (0x2201) fn 2 = get_sensor_dpi(sensor_idx=0)
        // resp[5..7] = current DPI (big-endian u16)
        let resp = self.request_long(transport, dpi_idx, 0x02, &[0x00])?;
        let current_dpi = u16::from_be_bytes([resp[5], resp[6]]) as u32;
        Ok(MouseState {
            current_dpi: Some(current_dpi),
            dpi_stages: vec![current_dpi],
            polling_rate_hz: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omnihid_core::MockHidTransport;

    fn sample_logi_endpoint() -> HidEndpointInfo {
        HidEndpointInfo {
            path: "mock://logi-hidpp".to_string(),
            vid: 0x046D,
            pid: 0xC547,
            version_number: 1,
            usage_page: 0xFF00,
            usage: 0x0002,
            interface_number: Some(2),
            input_report_len: 20,
            output_report_len: 20,
            feature_report_len: 0,
            manufacturer: Some("Logitech".to_string()),
            product: Some("PRO X SUPERLIGHT".to_string()),
            serial_number: None,
        }
    }

    #[test]
    fn reads_unified_battery_and_dpi_via_golden_packets() {
        let mut mock = MockHidTransport::new(sample_logi_endpoint());
        let adapter = Hidpp20Adapter::for_device_index(0x01);

        // 1. Root lookup for 0x1004 -> feature index 0x07
        let mut root_bat = vec![0u8; 20];
        root_bat[0] = 0x11;
        root_bat[1] = 0x01;
        root_bat[2] = 0x00;
        root_bat[3] = 0x0A;
        root_bat[4] = 0x07;
        mock.push_read_response(root_bat);

        // 2. Unified Battery reply: 84%, charging (state=1)
        let mut bat_resp = vec![0u8; 20];
        bat_resp[0] = 0x11;
        bat_resp[1] = 0x01;
        bat_resp[2] = 0x07;
        bat_resp[3] = 0x1A;
        bat_resp[4] = 84;
        bat_resp[6] = 1;
        mock.push_read_response(bat_resp);

        let battery = adapter.read_battery(&mut mock).unwrap();
        assert_eq!(battery.level_percent, 84);
        assert!(battery.charging);

        // 3. Root lookup for 0x2201 -> feature index 0x0B
        let mut root_dpi = vec![0u8; 20];
        root_dpi[0] = 0x11;
        root_dpi[1] = 0x01;
        root_dpi[2] = 0x00;
        root_dpi[3] = 0x0A;
        root_dpi[4] = 0x0B;
        mock.push_read_response(root_dpi);

        // 4. Sensor DPI reply: 1600 (0x0640)
        let mut dpi_resp = vec![0u8; 20];
        dpi_resp[0] = 0x11;
        dpi_resp[1] = 0x01;
        dpi_resp[2] = 0x0B;
        dpi_resp[3] = 0x2A;
        dpi_resp[5] = 0x06;
        dpi_resp[6] = 0x40;
        mock.push_read_response(dpi_resp);

        let mouse = adapter.read_mouse_state(&mut mock).unwrap();
        assert_eq!(mouse.current_dpi, Some(1600));
    }
}
