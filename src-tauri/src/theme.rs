//! System look (accent colour, Windows build), "New" menu templates and drive capacities.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use serde::Serialize;
use windows::core::{HSTRING, PWSTR};
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER,
    HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_ANY,
};

use crate::fs_ops::{normalize_dir, path_str, unique_target};
use crate::plan::validate_name;

fn reg_bytes(root: HKEY, key: &str, value: &str) -> Option<Vec<u8>> {
    let (k, v) = (HSTRING::from(key), HSTRING::from(value));
    let mut len = 0u32;
    unsafe {
        if RegGetValueW(root, &k, &v, RRF_RT_ANY, None, None, Some(&mut len)).is_err() || len > 1 << 20 {
            return None;
        }
        let mut buf = vec![0u8; len as usize + 2];
        len = buf.len() as u32;
        if RegGetValueW(root, &k, &v, RRF_RT_ANY, None, Some(buf.as_mut_ptr().cast()), Some(&mut len)).is_err() {
            return None;
        }
        buf.truncate(len as usize);
        Some(buf)
    }
}

fn reg_str(root: HKEY, key: &str, value: &str) -> Option<String> {
    let b = reg_bytes(root, key, value)?;
    let w: Vec<u16> = b.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|&c| c != 0).collect();
    Some(String::from_utf16_lossy(&w))
}

fn class_extensions() -> Vec<String> {
    let mut out = Vec::new();
    unsafe {
        let mut h = HKEY::default();
        if RegOpenKeyExW(HKEY_CLASSES_ROOT, None, None, KEY_READ, &mut h).is_err() {
            return out;
        }
        let mut i = 0;
        loop {
            let mut buf = [0u16; 260];
            let mut n = buf.len() as u32;
            if RegEnumKeyExW(h, i, Some(PWSTR(buf.as_mut_ptr())), &mut n, None, None, None, None).is_err() {
                break;
            }
            let name = String::from_utf16_lossy(&buf[..n as usize]);
            if let Some(ext) = name.strip_prefix('.').filter(|e| !e.is_empty()) {
                out.push(ext.to_lowercase());
            }
            i += 1;
        }
        let _ = RegCloseKey(h);
    }
    out
}

pub fn build() -> u32 {
    static B: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    *B.get_or_init(|| {
        reg_str(HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuild")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemLook {
    pub build: u32,
    /// "#rrggbb" accent for dark / light backgrounds (what Windows controls use).
    pub accent_dark: String,
    pub accent_light: String,
}

pub fn system_look() -> SystemLook {
    let palette =
        reg_bytes(HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Explorer\Accent", "AccentPalette")
            .filter(|b| b.len() >= 32);
    let at = |i: usize, dflt: &str| match &palette {
        Some(p) => format!("#{:02x}{:02x}{:02x}", p[i * 4], p[i * 4 + 1], p[i * 4 + 2]),
        None => dflt.into(),
    };
    SystemLook { build: build(), accent_dark: at(1, "#60cdff"), accent_light: at(4, "#005fb8") }
}

// ---------------------------------------------------------------------------
// drives
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
pub struct DriveInfo {
    pub path: String,
    /// "Local Disk", "USB Drive"…
    pub kind: String,
    pub fs: String,
    pub total: u64,
    pub free: u64,
}

fn drive_info(root: &str) -> DriveInfo {
    use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, GetVolumeInformationW};
    let w = HSTRING::from(root);
    let kind = match unsafe { GetDriveTypeW(&w) } {
        2 => "USB Drive",
        4 => "Network Drive",
        5 => "CD Drive",
        6 => "RAM Disk",
        _ => "Local Disk",
    };
    let mut d = DriveInfo { path: root.into(), kind: kind.into(), ..Default::default() };
    unsafe {
        let (mut free, mut total) = (0u64, 0u64);
        if GetDiskFreeSpaceExW(&w, Some(&mut free), Some(&mut total), None).is_ok() {
            d.free = free;
            d.total = total;
        }
        let mut fs = [0u16; 64];
        if GetVolumeInformationW(&w, None, None, None, None, Some(&mut fs)).is_ok() {
            let n = fs.iter().position(|&c| c == 0).unwrap_or(0);
            d.fs = String::from_utf16_lossy(&fs[..n]);
        }
    }
    d
}

/// Capacity of every drive. A drive that doesn't answer in time is reported without sizes.
pub fn drives() -> Vec<DriveInfo> {
    let waits: Vec<_> = crate::places::list_places()
        .into_iter()
        .filter(|p| p.kind == "drive")
        .map(|p| {
            let (tx, rx) = mpsc::channel();
            let root = p.path.clone();
            std::thread::spawn(move || {
                let _ = tx.send(drive_info(&root));
            });
            (p.path, rx)
        })
        .collect();
    waits
        .into_iter()
        .map(|(path, rx)| {
            rx.recv_timeout(Duration::from_secs(3)).unwrap_or_else(|_| DriveInfo { path, ..Default::default() })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// New ▸ …
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct NewTemplate {
    pub ext: String,
    pub name: String,
}

enum Template {
    Empty,
    Data(Vec<u8>),
    File(PathBuf),
}

fn template_file(name: &str) -> Option<PathBuf> {
    let p = PathBuf::from(name);
    if p.is_absolute() {
        return p.is_file().then_some(p);
    }
    let win = std::env::var_os("windir").map(|w| PathBuf::from(w).join("ShellNew"));
    let data = std::env::var_os("ProgramData").map(|d| PathBuf::from(d).join(r"Microsoft\Windows\Templates"));
    [win, data].into_iter().flatten().map(|d| d.join(&p)).find(|c| c.is_file())
}

fn shell_new(ext: &str) -> Option<Template> {
    let dot = format!(".{ext}");
    let mut keys = vec![format!("{dot}\\ShellNew")];
    if let Some(prog) = reg_str(HKEY_CLASSES_ROOT, &dot, "").filter(|s| !s.is_empty()) {
        keys.push(format!("{dot}\\{prog}\\ShellNew"));
    }
    for k in keys {
        if reg_bytes(HKEY_CLASSES_ROOT, &k, "NullFile").is_some() {
            return Some(Template::Empty);
        }
        if let Some(f) = reg_str(HKEY_CLASSES_ROOT, &k, "FileName").as_deref().and_then(template_file) {
            return Some(Template::File(f));
        }
        if let Some(d) = reg_bytes(HKEY_CLASSES_ROOT, &k, "Data") {
            return Some(Template::Data(d));
        }
    }
    None
}

/// File types Windows offers in its "New" menu.
pub fn new_templates() -> Result<Vec<NewTemplate>, String> {
    let mut exts: Vec<String> = class_extensions()
        .into_iter()
        .filter(|e| !matches!(e.as_str(), "lnk" | "library-ms" | "zip") && shell_new(e).is_some())
        .collect();
    if !exts.iter().any(|e| e == "txt") {
        exts.push("txt".into());
    }
    let names = crate::shell::type_names(exts.clone())?;
    let mut out: Vec<NewTemplate> = exts.into_iter().zip(names).map(|(ext, name)| NewTemplate { ext, name }).collect();
    out.sort_by_key(|t| t.name.to_lowercase());
    Ok(out)
}

/// Creates `name` in `parent` from the registered template for its extension (empty otherwise).
pub fn create_file(parent: &str, name: &str) -> Result<String, String> {
    use std::io::Write;
    let dir = normalize_dir(parent)?;
    let name = name.trim();
    validate_name(name)?;
    let target = unique_target(&dir, name, false);
    let ext = Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let body = match shell_new(&ext) {
        Some(Template::Data(d)) => d,
        Some(Template::File(f)) => fs::read(f).map_err(|e| format!("Couldn't read the template: {e}"))?,
        _ => Vec::new(),
    };
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .and_then(|mut f| f.write_all(&body))
        .map_err(|e| format!("Couldn't create the file: {e}"))?;
    Ok(path_str(&target))
}

/// Opens the Windows "Create Shortcut" wizard for a folder.
pub fn shortcut_wizard(dir: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let target = unique_target(&normalize_dir(dir)?, "New shortcut.lnk", false);
    // The wizard expects the (empty) file to exist and finishes or removes it.
    fs::write(&target, b"").map_err(|e| format!("Couldn't create a shortcut here: {e}"))?;
    std::process::Command::new("rundll32.exe")
        .raw_arg(format!("appwiz.cpl,NewLinkHere {}", target.display()))
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn look_and_drives() {
        let l = system_look();
        assert!(l.build > 10000);
        assert_eq!(l.accent_dark.len(), 7);
        assert!(drives().iter().any(|d| d.total > 0));
    }

    #[test]
    fn creates_files() {
        let d = std::env::temp_dir().join(format!("lumen_new_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        let p = path_str(&d);
        let a = create_file(&p, "New Text Document.txt").unwrap();
        let b = create_file(&p, "New Text Document.txt").unwrap();
        assert_ne!(a, b);
        assert!(Path::new(&b).exists());
        assert!(create_file(&p, "..\\x.txt").is_err());
        assert!(new_templates().unwrap().iter().any(|t| t.ext == "txt"));
        let _ = fs::remove_dir_all(&d);
    }
}
