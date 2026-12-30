use std::io::ErrorKind;
use std::path::PathBuf;

/// Fail-closed check for `~/.echorelay-wecom/capture-only`.
/// Mirrors `lstat(path) == 0 || errno != ENOENT` from `wecom-ax.swift`.
pub fn capture_only_enabled(home: &str) -> bool {
    if home.trim().is_empty() {
        return true;
    }
    let path = PathBuf::from(home)
        .join(".echorelay-wecom")
        .join("capture-only");
    match std::fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(err) => err.kind() != ErrorKind::NotFound,
    }
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows::Win32::System::Pipes::PeekNamedPipe;
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
        DESKTOP_READOBJECTS, UOI_NAME,
    };
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    pub fn current_tick_ms() -> u32 {
        unsafe { GetTickCount() }
    }

    /// The Node bridge keeps stdin open as an active permission lease during
    /// `send-verified`. EOF, broken pipe, or unexpected extra bytes abort before UI writes.
    pub fn parent_connected() -> bool {
        let raw = std::io::stdin().as_raw_handle();
        let handle = HANDLE(raw);
        let mut avail: u32 = 0;
        let res = unsafe { PeekNamedPipe(handle, None, 0, None, Some(&mut avail), None) };
        res.is_ok() && avail == 0
    }

    /// Returns true only when the interactive desktop is `"Default"` (unlocked,
    /// not Winlogon/UAC/Screen-saver) and the user has been idle since `started_tick_ms`
    /// plus `min_margin_ms`.
    pub fn user_idle_and_unlocked(started_tick_ms: u32, min_margin_ms: u32) -> bool {
        let desktop_ok = unsafe {
            let Ok(hdesk) = OpenInputDesktop(
                DESKTOP_CONTROL_FLAGS(0),
                false,
                DESKTOP_READOBJECTS,
            ) else {
                return false;
            };
            let mut buf = [0u16; 128];
            let mut needed = 0u32;
            let info_ok = GetUserObjectInformationW(
                HANDLE(hdesk.0),
                UOI_NAME,
                Some(buf.as_mut_ptr() as *mut c_void),
                (buf.len() * size_of::<u16>()) as u32,
                Some(&mut needed),
            )
            .is_ok();
            let _ = CloseDesktop(hdesk);
            if !info_ok {
                return false;
            }
            let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            let name = String::from_utf16_lossy(&buf[..nul]);
            name.eq_ignore_ascii_case("Default")
        };
        if !desktop_ok {
            return false;
        }

        let mut lii = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if !unsafe { GetLastInputInfo(&mut lii) }.as_bool() {
            return false;
        }
        let now = unsafe { GetTickCount() };
        let idle_ms = now.wrapping_sub(lii.dwTime);
        let elapsed_ms = now.wrapping_sub(started_tick_ms);
        idle_ms > elapsed_ms.saturating_add(min_margin_ms)
    }

    fn token_is_elevated(process: HANDLE) -> Option<bool> {
        let mut token = HANDLE::default();
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.is_err() {
            return None;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenElevation,
                Some(&mut elevation as *mut _ as *mut c_void),
                size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            )
        }
        .is_ok();
        unsafe {
            let _ = CloseHandle(token);
        }
        if ok {
            Some(elevation.TokenIsElevated != 0)
        } else {
            None
        }
    }

    /// Checks whether the target process (`WXWork.exe`) is not elevated above our
    /// integrity level so UIPI will not silently drop UI Automation operations.
    pub fn check_uipi_accessible(target_pid: u32) -> bool {
        let Some(my_elevated) = token_is_elevated(unsafe { GetCurrentProcess() }) else {
            return false;
        };
        let Ok(target_proc) = (unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, target_pid)
        }) else {
            return false;
        };
        let target_elevated = token_is_elevated(target_proc);
        unsafe {
            let _ = CloseHandle(target_proc);
        }
        match target_elevated {
            Some(elevated) => !elevated || my_elevated,
            None => false,
        }
    }
}

#[cfg(not(windows))]
mod imp {
    #[allow(dead_code)]
    pub fn current_tick_ms() -> u32 {
        0
    }

    #[allow(dead_code)]
    pub fn parent_connected() -> bool {
        false
    }

    #[allow(dead_code)]
    pub fn user_idle_and_unlocked(_started_tick_ms: u32, _min_margin_ms: u32) -> bool {
        false
    }

    #[allow(dead_code)]
    pub fn check_uipi_accessible(_target_pid: u32) -> bool {
        false
    }
}

#[cfg(windows)]
pub use imp::{
    check_uipi_accessible, current_tick_ms, parent_connected, user_idle_and_unlocked,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_capture_only_marker_detection() {
        let base = std::env::temp_dir().join(format!("wecom-uia-guard-{}", std::process::id()));
        let dir = base.join(".echorelay-wecom");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&dir).unwrap();
        let home = base.to_string_lossy().to_string();

        assert!(!capture_only_enabled(&home));
        std::fs::write(dir.join("capture-only"), "1\n").unwrap();
        assert!(capture_only_enabled(&home));
        assert!(capture_only_enabled(""));

        let _ = std::fs::remove_dir_all(&base);
    }
}
