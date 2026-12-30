#[cfg(windows)]
mod imp {
    use std::fs;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use std::path::PathBuf;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, ERROR_SHARING_VIOLATION, HANDLE};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
        FILE_GENERIC_WRITE, FILE_SHARE_MODE, OPEN_ALWAYS,
    };

    /// Keeps the exclusive Win32 file handle open until process exit so no two
    /// native helpers can touch UI Automation simultaneously.
    pub struct AxLease {
        handle: HANDLE,
    }

    impl Drop for AxLease {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.handle);
            }
        }
    }

    pub fn acquire_ax_lease(home: &str) -> Result<AxLease, &'static str> {
        if home.trim().is_empty() {
            return Err("AX_UNSAFE_PATH");
        }
        let dir = PathBuf::from(home).join(".echorelay-wecom");
        if let Err(_) = fs::create_dir_all(&dir) {
            return Err("AX_UNSAFE_PATH");
        }
        let dir_meta = fs::symlink_metadata(&dir).map_err(|_| "AX_UNSAFE_PATH")?;
        if !dir_meta.is_dir()
            || dir_meta.file_type().is_symlink()
            || (dir_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
        {
            return Err("AX_UNSAFE_PATH");
        }

        let lock_path = dir.join("native.lock");
        let wide: Vec<u16> = lock_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                FILE_GENERIC_READ.0 | FILE_GENERIC_WRITE.0,
                FILE_SHARE_MODE(0),
                None,
                OPEN_ALWAYS,
                FILE_FLAGS_AND_ATTRIBUTES(FILE_ATTRIBUTE_NORMAL.0 | FILE_FLAG_OPEN_REPARSE_POINT.0),
                HANDLE::default(),
            )
        }
        .map_err(|err| {
            if err.code() == ERROR_SHARING_VIOLATION.to_hresult() {
                "AX_OWNER_BUSY"
            } else {
                "AX_UNSAFE_PATH"
            }
        })?;

        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let ok = unsafe { GetFileInformationByHandle(handle, &mut info) }.is_ok();
        if !ok
            || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0) != 0
            || info.nNumberOfLinks != 1
        {
            unsafe {
                let _ = CloseHandle(handle);
            }
            return Err("AX_UNSAFE_PATH");
        }

        Ok(AxLease { handle })
    }
}

#[cfg(not(windows))]
mod imp {
    pub struct AxLease;

    pub fn acquire_ax_lease(_home: &str) -> Result<AxLease, &'static str> {
        Err("AX_UNSUPPORTED_PLATFORM")
    }
}

pub use imp::acquire_ax_lease;
