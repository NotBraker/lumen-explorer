//! Sidebar places: well-known user folders and drives.

use std::path::PathBuf;

use crate::model::Place;

#[cfg(windows)]
mod win {
    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetLogicalDrives() -> u32;
        pub fn GetDriveTypeW(root: *const u16) -> u32;
        pub fn GetVolumeInformationW(
            root: *const u16,
            name_buf: *mut u16,
            name_size: u32,
            serial: *mut u32,
            max_component: *mut u32,
            flags: *mut u32,
            fs_name: *mut u16,
            fs_name_size: u32,
        ) -> i32;
    }

    pub fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn drive_type(root: &str) -> u32 {
        let w = wide(root);
        // SAFETY: `w` is a valid NUL-terminated UTF-16 string.
        unsafe { GetDriveTypeW(w.as_ptr()) }
    }

    pub fn volume_label(root: &str) -> Option<String> {
        let w = wide(root);
        let mut buf = [0u16; 261];
        // SAFETY: buffers are valid for the given sizes; optional out-params are null.
        let ok = unsafe {
            GetVolumeInformationW(
                w.as_ptr(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
            )
        };
        if ok == 0 {
            return None;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let s = String::from_utf16_lossy(&buf[..len]);
        (!s.trim().is_empty()).then_some(s)
    }
}

#[cfg(windows)]
fn drives() -> Vec<Place> {
    // SAFETY: no arguments, returns a bitmask.
    let mask = unsafe { win::GetLogicalDrives() };
    let mut out = Vec::new();
    for i in 0..26u32 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let letter = (b'A' + i as u8) as char;
        let root = format!("{letter}:\\");
        let dt = win::drive_type(&root);
        let short = format!("{letter}:");
        let name = match dt {
            // DRIVE_FIXED: label lookup is fast and safe
            3 => match win::volume_label(&root) {
                Some(l) => format!("{l} ({short})"),
                None => format!("Local Disk ({short})"),
            },
            2 => format!("Removable Disk ({short})"),
            4 => format!("Network Drive ({short})"),
            5 => format!("CD Drive ({short})"),
            6 => format!("RAM Disk ({short})"),
            _ => short.clone(),
        };
        out.push(Place { name, path: root, kind: "drive".into() });
    }
    out
}

#[cfg(not(windows))]
fn drives() -> Vec<Place> {
    vec![Place { name: "/".into(), path: "/".into(), kind: "drive".into() }]
}

pub fn list_places() -> Vec<Place> {
    let mut out = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from) {
        if home.is_dir() {
            out.push(Place { name: "Home".into(), path: home.to_string_lossy().into_owned(), kind: "home".into() });
        }
        let onedrive = std::env::var_os("OneDrive").map(PathBuf::from);
        for (dir, kind) in [
            ("Desktop", "desktop"),
            ("Documents", "documents"),
            ("Downloads", "downloads"),
            ("Pictures", "pictures"),
            ("Music", "music"),
            ("Videos", "videos"),
        ] {
            let mut p = home.join(dir);
            if !p.is_dir() {
                // OneDrive folder backup redirects some known folders.
                match onedrive.as_ref().map(|o| o.join(dir)) {
                    Some(o) if o.is_dir() => p = o,
                    _ => continue,
                }
            }
            out.push(Place { name: dir.into(), path: p.to_string_lossy().into_owned(), kind: kind.into() });
        }
    }
    out.extend(drives());
    out
}
