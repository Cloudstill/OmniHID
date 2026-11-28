use std::collections::HashSet;
use std::sync::mpsc;

use crate::model::{HidEndpointInfo, HotplugEvent};
use crate::transport::{HidTransport, TransportResult};

#[cfg(windows)]
pub mod windows;

pub fn enumerate_hid_endpoints() -> Vec<HidEndpointInfo> {
    #[cfg(windows)]
    {
        windows::enumerate_hid_endpoints()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

pub fn open_transport(endpoint: &HidEndpointInfo) -> TransportResult<Box<dyn HidTransport>> {
    #[cfg(windows)]
    {
        windows::WinHidTransport::open(endpoint.clone()).map(|t| Box::new(t) as Box<dyn HidTransport>)
    }
    #[cfg(not(windows))]
    {
        let _ = endpoint;
        Err(crate::transport::TransportError::Io(
            "Platform HID transport not implemented yet".to_string(),
        ))
    }
}

pub fn list_running_process_names() -> HashSet<String> {
    #[cfg(windows)]
    {
        windows::list_running_process_names()
    }
    #[cfg(not(windows))]
    {
        HashSet::new()
    }
}

pub fn start_hotplug_watcher() -> Result<mpsc::Receiver<HotplugEvent>, String> {
    #[cfg(windows)]
    {
        windows::start_hotplug_watcher()
    }
    #[cfg(not(windows))]
    {
        Err("Hotplug watcher not implemented on this OS".to_string())
    }
}

/// Returns the executable filename (e.g. "cs2.exe") of the currently focused foreground window.
/// Uses standard Win32 read-only window/process metadata APIs (no injection or input hooks).
pub fn get_foreground_process_name() -> Option<String> {
    #[cfg(windows)]
    {
        windows::get_foreground_process_name()
    }
    #[cfg(not(windows))]
    {
        None
    }
}
