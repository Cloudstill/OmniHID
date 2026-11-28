use omnihid_core::{
    BatteryReading, CapabilityManifest, HidEndpointInfo, HidTransport, KeyboardState, MouseState,
    TransportError,
};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("Transport error: {0}")]
    Transport(#[from] TransportError),
    #[error("Unsupported capability or feature: {0}")]
    Unsupported(String),
    #[error("Invalid or unexpected response packet: {0}")]
    InvalidResponse(String),
    #[error("Blocked unsafe command (DFU/Bootloader safety guardrail): {0}")]
    BlockedUnsafeCommand(String),
}

pub type ProtocolResult<T> = Result<T, ProtocolError>;

pub trait ProtocolAdapter: Send + Sync {
    fn id(&self) -> &'static str;
    fn matches(&self, endpoint: &HidEndpointInfo) -> bool;
    fn probe_capabilities(
        &self,
        transport: &mut dyn HidTransport,
    ) -> ProtocolResult<CapabilityManifest>;

    fn read_battery(&self, _transport: &mut dyn HidTransport) -> ProtocolResult<BatteryReading> {
        Err(ProtocolError::Unsupported("battery".to_string()))
    }

    fn read_mouse_state(&self, _transport: &mut dyn HidTransport) -> ProtocolResult<MouseState> {
        Err(ProtocolError::Unsupported("mouse_state".to_string()))
    }

    fn read_keyboard_state(
        &self,
        _transport: &mut dyn HidTransport,
    ) -> ProtocolResult<KeyboardState> {
        Err(ProtocolError::Unsupported("keyboard_state".to_string()))
    }
}
