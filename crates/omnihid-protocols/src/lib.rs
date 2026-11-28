pub mod adapter;
pub mod declarative;
pub mod hidpp20;
pub mod via;

pub use adapter::{ProtocolAdapter, ProtocolError, ProtocolResult};
pub use declarative::DeclarativeDeviceSpec;
pub use hidpp20::Hidpp20Adapter;
pub use via::ViaAdapter;
