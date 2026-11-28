use omnihid_core::{
    CapabilityManifest, HidEndpointInfo, HidTransport, KeyboardCapability, KeyboardState,
};

use crate::adapter::{ProtocolAdapter, ProtocolError, ProtocolResult};

const VIA_USAGE_PAGE: u16 = 0xFF60;
const VIA_USAGE: u16 = 0x0061;
const VIA_CMD_GET_PROTOCOL_VERSION: u8 = 0x01;
const VIA_CMD_GET_LAYER_COUNT: u8 = 0x11;

/// Standard QMK / VIA raw HID protocol adapter (read-only discovery & state query MVP).
pub struct ViaAdapter;

impl ViaAdapter {
    fn send_via_command(
        transport: &mut dyn HidTransport,
        cmd_id: u8,
        payload: &[u8],
    ) -> ProtocolResult<Vec<u8>> {
        // Windows HID write expects Report ID 0x00 prefix + 32-byte VIA packet = 33 bytes
        let mut req = vec![0u8; 33];
        req[0] = 0x00;
        req[1] = cmd_id;
        let copy_len = payload.len().min(31);
        req[2..2 + copy_len].copy_from_slice(&payload[..copy_len]);

        transport.write_report(&req)?;

        let mut resp = vec![0u8; 33];
        let n = transport.read_report_timeout(&mut resp, 400)?;
        if n < 2 {
            return Err(ProtocolError::InvalidResponse(
                "VIA response shorter than 2 bytes".to_string(),
            ));
        }

        // Normalize response whether OS includes leading 0x00 report ID or not
        let slice = if resp[0] == 0x00 && n >= 3 && resp[1] == cmd_id {
            resp[1..n].to_vec()
        } else if resp[0] == cmd_id {
            resp[..n].to_vec()
        } else {
            return Err(ProtocolError::InvalidResponse(format!(
                "VIA unexpected command echo: {:02X} {:02X}",
                resp[0], resp[1]
            )));
        };

        Ok(slice)
    }

    pub fn get_protocol_version(transport: &mut dyn HidTransport) -> ProtocolResult<u16> {
        let resp = Self::send_via_command(transport, VIA_CMD_GET_PROTOCOL_VERSION, &[])?;
        if resp.len() < 3 {
            return Err(ProtocolError::InvalidResponse(
                "VIA protocol version packet truncated".to_string(),
            ));
        }
        Ok(u16::from_be_bytes([resp[1], resp[2]]))
    }

    pub fn get_layer_count(transport: &mut dyn HidTransport) -> ProtocolResult<u8> {
        let resp = Self::send_via_command(transport, VIA_CMD_GET_LAYER_COUNT, &[])?;
        if resp.len() < 2 {
            return Err(ProtocolError::InvalidResponse(
                "VIA layer count packet truncated".to_string(),
            ));
        }
        Ok(resp[1])
    }
}

impl ProtocolAdapter for ViaAdapter {
    fn id(&self) -> &'static str {
        "qmk_via"
    }

    fn matches(&self, endpoint: &HidEndpointInfo) -> bool {
        endpoint.usage_page == VIA_USAGE_PAGE && endpoint.usage == VIA_USAGE
    }

    fn probe_capabilities(
        &self,
        transport: &mut dyn HidTransport,
    ) -> ProtocolResult<CapabilityManifest> {
        let _version = Self::get_protocol_version(transport)?;
        let layers = Self::get_layer_count(transport).unwrap_or(4);
        Ok(CapabilityManifest {
            battery: None,
            mouse: None,
            keyboard: Some(KeyboardCapability {
                protocol: "via".to_string(),
                layers,
                rapid_trigger: false,
            }),
        })
    }

    fn read_keyboard_state(
        &self,
        transport: &mut dyn HidTransport,
    ) -> ProtocolResult<KeyboardState> {
        let protocol_version = Self::get_protocol_version(transport)?;
        let layer_count = Self::get_layer_count(transport).ok();
        Ok(KeyboardState {
            protocol_version: Some(protocol_version),
            layer_count,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omnihid_core::MockHidTransport;

    fn sample_via_endpoint() -> HidEndpointInfo {
        HidEndpointInfo {
            path: "mock://via".to_string(),
            vid: 0x3434,
            pid: 0x0101,
            version_number: 1,
            usage_page: 0xFF60,
            usage: 0x0061,
            interface_number: Some(1),
            input_report_len: 33,
            output_report_len: 33,
            feature_report_len: 0,
            manufacturer: Some("Keychron".to_string()),
            product: Some("Keychron Q1".to_string()),
            serial_number: None,
        }
    }

    #[test]
    fn parses_via_version_and_layers() {
        let mut mock = MockHidTransport::new(sample_via_endpoint());
        // Report ID 0x00, cmd 0x01, protocol v0x000C (12)
        let mut ver_resp = vec![0u8; 33];
        ver_resp[1] = 0x01;
        ver_resp[2] = 0x00;
        ver_resp[3] = 0x0C;
        mock.push_read_response(ver_resp);

        // Report ID 0x00, cmd 0x11, 4 layers
        let mut layer_resp = vec![0u8; 33];
        layer_resp[1] = 0x11;
        layer_resp[2] = 4;
        mock.push_read_response(layer_resp);

        let adapter = ViaAdapter;
        assert!(adapter.matches(mock.endpoint()));
        let state = adapter.read_keyboard_state(&mut mock).unwrap();
        assert_eq!(state.protocol_version, Some(0x000C));
        assert_eq!(state.layer_count, Some(4));
    }
}
