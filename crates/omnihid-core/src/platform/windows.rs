use std::collections::HashSet;
use std::ffi::c_void;
use std::mem::{self, MaybeUninit};
use std::ptr;
use std::sync::mpsc;
use std::thread;

use windows_sys::core::GUID;
use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
    SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInterfaces, SetupDiGetClassDevsW,
    SetupDiGetDeviceInterfaceDetailW, DIGCF_DEVICEINTERFACE, DIGCF_PRESENT,
    SP_DEVICE_INTERFACE_DATA, SP_DEVICE_INTERFACE_DETAIL_DATA_W,
};
use windows_sys::Win32::Devices::HumanInterfaceDevice::{
    HidD_FreePreparsedData, HidD_GetAttributes, HidD_GetFeature, HidD_GetHidGuid,
    HidD_GetManufacturerString, HidD_GetPreparsedData, HidD_GetProductString,
    HidD_GetSerialNumberString, HidD_SetFeature, HidP_GetCaps, HIDD_ATTRIBUTES, HIDP_CAPS,
    HIDP_STATUS_SUCCESS,
};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED,
    ERROR_SHARING_VIOLATION, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM, LRESULT, WAIT_OBJECT_0,
    WAIT_TIMEOUT, WPARAM,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::{
    CreateEventW, OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetForegroundWindow, GetMessageW,
    GetWindowThreadProcessId, RegisterClassW, RegisterDeviceNotificationW, TranslateMessage,
    DBT_DEVICEARRIVAL, DBT_DEVICEREMOVECOMPLETE, DBT_DEVTYP_DEVICEINTERFACE,
    DEVICE_NOTIFY_WINDOW_HANDLE, DEV_BROADCAST_DEVICEINTERFACE_W, DEV_BROADCAST_HDR, HWND_MESSAGE,
    MSG, WM_DEVICECHANGE, WNDCLASSW,
};

use crate::model::{HidEndpointInfo, HotplugEvent};
use crate::transport::{HidTransport, TransportError, TransportResult};

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn wide_buf_to_string(buf: &[u16]) -> Option<String> {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn parse_interface_number(path: &str) -> Option<i32> {
    let lower = path.to_lowercase();
    let idx = lower.find("mi_")?;
    let hex = lower.get(idx + 3..idx + 5)?;
    i32::from_str_radix(hex, 16).ok()
}

fn query_hid_string(
    handle: HANDLE,
    query_fn: unsafe extern "system" fn(HANDLE, *mut c_void, u32) -> u8,
) -> Option<String> {
    let mut buf = [0u16; 256];
    let ok = unsafe {
        query_fn(
            handle,
            buf.as_mut_ptr() as *mut c_void,
            (buf.len() * 2) as u32,
        )
    };
    if ok != 0 {
        wide_buf_to_string(&buf)
    } else {
        None
    }
}

pub fn enumerate_hid_endpoints() -> Vec<HidEndpointInfo> {
    let mut results = Vec::new();
    unsafe {
        let mut hid_guid: GUID = mem::zeroed();
        HidD_GetHidGuid(&mut hid_guid);

        let dev_info = SetupDiGetClassDevsW(
            &hid_guid,
            ptr::null(),
            ptr::null_mut(),
            DIGCF_PRESENT | DIGCF_DEVICEINTERFACE,
        );
        if dev_info == INVALID_HANDLE_VALUE as isize {
            return results;
        }

        let mut index = 0u32;
        loop {
            let mut iface_data: SP_DEVICE_INTERFACE_DATA = mem::zeroed();
            iface_data.cbSize = mem::size_of::<SP_DEVICE_INTERFACE_DATA>() as u32;

            let ok = SetupDiEnumDeviceInterfaces(
                dev_info,
                ptr::null(),
                &hid_guid,
                index,
                &mut iface_data,
            );
            if ok == 0 {
                break;
            }
            index += 1;

            let mut required_size = 0u32;
            SetupDiGetDeviceInterfaceDetailW(
                dev_info,
                &iface_data,
                ptr::null_mut(),
                0,
                &mut required_size,
                ptr::null_mut(),
            );
            if required_size == 0 {
                continue;
            }

            let mut detail_buf = vec![0u8; required_size as usize];
            let detail_ptr = detail_buf.as_mut_ptr() as *mut SP_DEVICE_INTERFACE_DETAIL_DATA_W;
            #[cfg(target_pointer_width = "64")]
            {
                (*detail_ptr).cbSize = 8;
            }
            #[cfg(target_pointer_width = "32")]
            {
                (*detail_ptr).cbSize = 6;
            }

            let ok = SetupDiGetDeviceInterfaceDetailW(
                dev_info,
                &iface_data,
                detail_ptr,
                required_size,
                ptr::null_mut(),
                ptr::null_mut(),
            );
            if ok == 0 {
                continue;
            }

            let path_ptr = ptr::addr_of!((*detail_ptr).DevicePath) as *const u16;
            let mut len = 0usize;
            while *path_ptr.add(len) != 0 {
                len += 1;
            }
            let path = String::from_utf16_lossy(std::slice::from_raw_parts(path_ptr, len));

            // Open with desired_access = 0 (metadata query only) so OS-protected mice/keyboards
            // can still be enumerated cleanly without triggering ERROR_ACCESS_DENIED.
            let wide_path = to_wide_null(&path);
            let handle = CreateFileW(
                wide_path.as_ptr(),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                ptr::null(),
                OPEN_EXISTING,
                0,
                ptr::null_mut(),
            );
            if handle == INVALID_HANDLE_VALUE {
                continue;
            }

            let mut attrs: HIDD_ATTRIBUTES = mem::zeroed();
            attrs.Size = mem::size_of::<HIDD_ATTRIBUTES>() as u32;
            if HidD_GetAttributes(handle, &mut attrs) != 0 {
                let mut usage_page = 0u16;
                let mut usage = 0u16;
                let mut input_len = 0u16;
                let mut output_len = 0u16;
                let mut feature_len = 0u16;

                let mut preparsed: isize = 0;
                if HidD_GetPreparsedData(handle, &mut preparsed) != 0 {
                    let mut caps: HIDP_CAPS = mem::zeroed();
                    if HidP_GetCaps(preparsed, &mut caps) == HIDP_STATUS_SUCCESS {
                        usage_page = caps.UsagePage;
                        usage = caps.Usage;
                        input_len = caps.InputReportByteLength;
                        output_len = caps.OutputReportByteLength;
                        feature_len = caps.FeatureReportByteLength;
                    }
                    HidD_FreePreparsedData(preparsed);
                }

                let manufacturer = query_hid_string(handle, HidD_GetManufacturerString);
                let product = query_hid_string(handle, HidD_GetProductString);
                let serial_number = query_hid_string(handle, HidD_GetSerialNumberString);
                let interface_number = parse_interface_number(&path);

                results.push(HidEndpointInfo {
                    path,
                    vid: attrs.VendorID,
                    pid: attrs.ProductID,
                    version_number: attrs.VersionNumber,
                    usage_page,
                    usage,
                    interface_number,
                    input_report_len: input_len,
                    output_report_len: output_len,
                    feature_report_len: feature_len,
                    manufacturer,
                    product,
                    serial_number,
                });
            }

            CloseHandle(handle);
        }

        SetupDiDestroyDeviceInfoList(dev_info);
    }
    results
}

pub struct WinHidTransport {
    endpoint: HidEndpointInfo,
    handle: HANDLE,
}

unsafe impl Send for WinHidTransport {}

impl WinHidTransport {
    pub fn open(endpoint: HidEndpointInfo) -> TransportResult<Self> {
        let wide_path = to_wide_null(&endpoint.path);
        let handle = unsafe {
            CreateFileW(
                wide_path.as_ptr(),
                FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED,
                ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            let err = unsafe { GetLastError() };
            return match err {
                ERROR_SHARING_VIOLATION | ERROR_ACCESS_DENIED => {
                    Err(TransportError::ConflictLocked(format!(
                        "Win32 error {} opening {}",
                        err, endpoint.path
                    )))
                }
                _ => Err(TransportError::NotFound(format!(
                    "Win32 error {} opening {}",
                    err, endpoint.path
                ))),
            };
        }
        Ok(Self { endpoint, handle })
    }

    /// The caller must keep the buffer used by `start` alive until this method returns.
    unsafe fn run_overlapped(
        &mut self,
        operation: &str,
        timeout_ms: u32,
        start: impl FnOnce(HANDLE, *mut u32, *mut OVERLAPPED) -> i32,
    ) -> TransportResult<usize> {
        let event = CreateEventW(ptr::null(), 1, 0, ptr::null());
        if event.is_null() {
            return Err(TransportError::Io(format!(
                "CreateEventW failed: {}",
                GetLastError()
            )));
        }

        let mut overlapped: OVERLAPPED = mem::zeroed();
        overlapped.hEvent = event;
        let mut bytes = 0u32;
        let result = if start(self.handle, &mut bytes, &mut overlapped) != 0 {
            Ok(bytes as usize)
        } else {
            let error = GetLastError();
            if error != ERROR_IO_PENDING {
                Err(TransportError::Io(format!("{operation} error {error}")))
            } else {
                let wait = WaitForSingleObject(event, timeout_ms);
                if wait == WAIT_OBJECT_0 {
                    if GetOverlappedResult(self.handle, &overlapped, &mut bytes, 0) != 0 {
                        Ok(bytes as usize)
                    } else {
                        Err(TransportError::Io(format!(
                            "{operation} completion error {}",
                            GetLastError()
                        )))
                    }
                } else {
                    let wait_error = GetLastError();
                    // CancelIoEx only requests cancellation. Drain completion before the
                    // stack OVERLAPPED, caller's buffer, or event can be released.
                    CancelIoEx(self.handle, &overlapped);
                    let completed = GetOverlappedResult(self.handle, &overlapped, &mut bytes, 1);
                    let completion_error = if completed != 0 { 0 } else { GetLastError() };
                    if wait != WAIT_TIMEOUT {
                        Err(TransportError::Io(format!(
                            "{operation} wait failed: {wait_error}; completion error {completion_error}"
                        )))
                    } else if completed != 0 {
                        // Completion and cancellation may race; don't report a successful write
                        // as a timeout that would invite the caller to repeat it.
                        Ok(bytes as usize)
                    } else if completion_error == ERROR_OPERATION_ABORTED {
                        Err(TransportError::Timeout(timeout_ms))
                    } else {
                        Err(TransportError::Io(format!(
                            "{operation} completion error {completion_error}"
                        )))
                    }
                }
            }
        };
        CloseHandle(event);
        result
    }
}

impl Drop for WinHidTransport {
    fn drop(&mut self) {
        if self.handle != INVALID_HANDLE_VALUE && !self.handle.is_null() {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }
}

impl HidTransport for WinHidTransport {
    fn endpoint(&self) -> &HidEndpointInfo {
        &self.endpoint
    }

    fn write_report(&mut self, data: &[u8]) -> TransportResult<usize> {
        let len = u32::try_from(data.len())
            .map_err(|_| TransportError::Io("HID write buffer too large".into()))?;
        unsafe {
            self.run_overlapped("WriteFile", 1000, |handle, done, overlapped| {
                WriteFile(handle, data.as_ptr(), len, done, overlapped)
            })
        }
    }

    fn read_report_timeout(&mut self, buf: &mut [u8], timeout_ms: u32) -> TransportResult<usize> {
        let len = u32::try_from(buf.len())
            .map_err(|_| TransportError::Io("HID read buffer too large".into()))?;
        unsafe {
            self.run_overlapped("ReadFile", timeout_ms, |handle, done, overlapped| {
                ReadFile(handle, buf.as_mut_ptr(), len, done, overlapped)
            })
        }
    }

    fn send_feature_report(&mut self, data: &[u8]) -> TransportResult<()> {
        let ok = unsafe {
            HidD_SetFeature(
                self.handle,
                data.as_ptr() as *const c_void,
                data.len() as u32,
            )
        };
        if ok != 0 {
            Ok(())
        } else {
            Err(TransportError::Io(format!(
                "HidD_SetFeature failed with error {}",
                unsafe { GetLastError() }
            )))
        }
    }

    fn get_feature_report(&mut self, buf: &mut [u8]) -> TransportResult<usize> {
        let ok = unsafe {
            HidD_GetFeature(
                self.handle,
                buf.as_mut_ptr() as *mut c_void,
                buf.len() as u32,
            )
        };
        if ok != 0 {
            Ok(buf.len())
        } else {
            Err(TransportError::Io(format!(
                "HidD_GetFeature failed with error {}",
                unsafe { GetLastError() }
            )))
        }
    }
}

/// Enumerates currently running Windows process executable names (lowercased)
/// to detect official peripheral drivers (G HUB, Synapse, iCUE, etc.).
pub fn list_running_process_names() -> HashSet<String> {
    let mut names = HashSet::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return names;
        }
        let mut entry: PROCESSENTRY32W = mem::zeroed();
        entry.dwSize = mem::size_of::<PROCESSENTRY32W>() as u32;

        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                if let Some(name) = wide_buf_to_string(&entry.szExeFile) {
                    names.insert(name.to_lowercase());
                }
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }
    names
}

// Thread-local sender used by the hidden Win32 message-only window callback.
thread_local! {
    static HOTPLUG_TX: std::cell::RefCell<Option<mpsc::Sender<HotplugEvent>>> =
        const { std::cell::RefCell::new(None) };
}

unsafe extern "system" fn hotplug_wndproc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_DEVICECHANGE {
        let event_type = wparam as u32;
        if event_type == DBT_DEVICEARRIVAL || event_type == DBT_DEVICEREMOVECOMPLETE {
            let mut path = None;
            if lparam != 0 {
                let hdr = &*(lparam as *const DEV_BROADCAST_HDR);
                if hdr.dbch_devicetype == DBT_DEVTYP_DEVICEINTERFACE {
                    let dev = &*(lparam as *const DEV_BROADCAST_DEVICEINTERFACE_W);
                    let p = ptr::addr_of!(dev.dbcc_name) as *const u16;
                    let mut len = 0usize;
                    while *p.add(len) != 0 {
                        len += 1;
                    }
                    path = Some(String::from_utf16_lossy(std::slice::from_raw_parts(p, len)));
                }
            }

            let evt = if event_type == DBT_DEVICEARRIVAL {
                HotplugEvent::Arrived { device_path: path }
            } else {
                HotplugEvent::Removed { device_path: path }
            };

            HOTPLUG_TX.with(|cell| {
                if let Some(tx) = cell.borrow().as_ref() {
                    let _ = tx.send(evt);
                }
            });
        }
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

/// Starts a background Win32 message-only window listening to `WM_DEVICECHANGE`
/// for HID device arrival and removal without busy polling.
pub fn start_hotplug_watcher() -> Result<mpsc::Receiver<HotplugEvent>, String> {
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("omnihid-win-hotplug".to_string())
        .spawn(move || unsafe {
            HOTPLUG_TX.with(|cell| {
                *cell.borrow_mut() = Some(tx);
            });

            let class_name = to_wide_null("OmniHIDHotplugHiddenWindow");
            let hinstance = GetModuleHandleW(ptr::null());

            let wc = WNDCLASSW {
                style: 0,
                lpfnWndProc: Some(hotplug_wndproc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinstance,
                hIcon: ptr::null_mut(),
                hCursor: ptr::null_mut(),
                hbrBackground: ptr::null_mut(),
                lpszMenuName: ptr::null(),
                lpszClassName: class_name.as_ptr(),
            };
            RegisterClassW(&wc);

            let hwnd = CreateWindowExW(
                0,
                class_name.as_ptr(),
                class_name.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                ptr::null_mut(),
                hinstance,
                ptr::null(),
            );
            if hwnd.is_null() {
                return;
            }

            let mut hid_guid: GUID = mem::zeroed();
            HidD_GetHidGuid(&mut hid_guid);

            let mut filter: DEV_BROADCAST_DEVICEINTERFACE_W = mem::zeroed();
            filter.dbcc_size = mem::size_of::<DEV_BROADCAST_DEVICEINTERFACE_W>() as u32;
            filter.dbcc_devicetype = DBT_DEVTYP_DEVICEINTERFACE;
            filter.dbcc_classguid = hid_guid;

            let _notify = RegisterDeviceNotificationW(
                hwnd,
                &filter as *const _ as *const c_void,
                DEVICE_NOTIFY_WINDOW_HANDLE,
            );

            let mut msg = MaybeUninit::<MSG>::zeroed();
            while GetMessageW(msg.as_mut_ptr(), ptr::null_mut(), 0, 0) > 0 {
                let m = msg.assume_init();
                TranslateMessage(&m);
                DispatchMessageW(&m);
            }
        })
        .map_err(|e| format!("Failed to spawn hotplug thread: {}", e))?;

    Ok(rx)
}

/// Reads the executable filename of the active foreground window using read-only
/// `PROCESS_QUERY_LIMITED_INFORMATION` access (anti-cheat safe, no hooks).
pub fn get_foreground_process_name() -> Option<String> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return None;
        }
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut buf = [0u16; 512];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        if ok == 0 || size == 0 {
            return None;
        }
        let full_path = String::from_utf16_lossy(&buf[..size as usize]);
        std::path::Path::new(&full_path)
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_string())
    }
}
