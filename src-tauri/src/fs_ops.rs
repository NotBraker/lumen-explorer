//! Blocking filesystem operations. Call these from `spawn_blocking`.

use std::collections::VecDeque;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::model::{DirListing, Entry, FolderTree, OpFailure, OpResult, TextPreview};
use crate::plan::{numbered_name, validate_name};

pub(crate) const ATTR_HIDDEN: u32 = 0x2;
pub(crate) const ATTR_SYSTEM: u32 = 0x4;
pub(crate) const ATTR_DIRECTORY: u32 = 0x10;
pub(crate) const ATTR_REPARSE: u32 = 0x400;

const NOISE_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".vs",
    ".gradle",
    "$recycle.bin",
    "system volume information",
];

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

#[cfg(windows)]
pub(crate) fn attrs(md: &fs::Metadata) -> u32 {
    use std::os::windows::fs::MetadataExt;
    md.file_attributes()
}
#[cfg(not(windows))]
pub(crate) fn attrs(md: &fs::Metadata) -> u32 {
    let mut a = 0;
    if md.is_dir() {
        a |= ATTR_DIRECTORY;
    }
    if md.file_type().is_symlink() {
        a |= ATTR_REPARSE;
    }
    a
}

pub(crate) fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

pub(crate) fn millis(md: &fs::Metadata) -> i64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Normalizes user input to an absolute, canonical path without `\\?\`.
pub fn normalize(input: &str) -> Result<PathBuf, String> {
    let t = input.trim();
    if t.is_empty() {
        return Err("Path is empty".into());
    }
    let mut s = t.to_string();
    // "C:" alone would resolve to the drive's current directory.
    if s.len() == 2 && s.as_bytes()[1] == b':' && s.as_bytes()[0].is_ascii_alphabetic() {
        s.push('\\');
    }
    dunce::canonicalize(&s).map_err(|e| format!("Cannot open '{t}': {e}"))
}

/// Normalizes an item path without resolving the item itself (so links stay links):
/// only the parent is canonicalized.
pub(crate) fn normalize_item(input: &str) -> Result<PathBuf, String> {
    let t = input.trim().trim_end_matches(['\\', '/']);
    let p = Path::new(t);
    match (p.parent(), p.file_name()) {
        (Some(parent), Some(name)) if !parent.as_os_str().is_empty() => {
            let parent = dunce::canonicalize(parent).map_err(|e| format!("Cannot open '{}': {e}", input.trim()))?;
            let item = parent.join(name);
            fs::symlink_metadata(&item).map_err(|e| format!("Cannot open '{}': {e}", input.trim()))?;
            Ok(item)
        }
        _ => normalize(input),
    }
}

pub(crate) fn normalize_dir(input: &str) -> Result<PathBuf, String> {
    let p = normalize(input)?;
    if !p.is_dir() {
        return Err(format!("Not a folder: {}", p.display()));
    }
    Ok(p)
}

pub(crate) fn entry_from(dir: &Path, name: String, md: &fs::Metadata) -> Entry {
    let a = attrs(md);
    let is_dir = a & ATTR_DIRECTORY != 0 || md.is_dir();
    let hidden = a & (ATTR_HIDDEN | ATTR_SYSTEM) != 0 || name.starts_with('.');
    let ext = if is_dir {
        String::new()
    } else {
        match name.rfind('.') {
            Some(i) if i > 0 && i + 1 < name.len() => name[i + 1..].to_lowercase(),
            _ => String::new(),
        }
    };
    Entry {
        path: path_str(&dir.join(&name)),
        name,
        is_dir,
        size: if is_dir { 0 } else { md.len() },
        modified: millis(md),
        ext,
        hidden,
    }
}

pub(crate) fn is_noise(name_lower: &str, rel_lower: &str) -> bool {
    NOISE_DIRS.contains(&name_lower) || rel_lower == "build/intermediates" || rel_lower.ends_with("/build/intermediates")
}

fn lower_path(p: &Path) -> String {
    p.to_string_lossy().to_lowercase()
}

/// True if `child` equals `parent` or lies inside it (case-insensitive, canonical inputs).
pub(crate) fn is_within(child: &Path, parent: &Path) -> bool {
    let c = lower_path(child);
    let p = lower_path(parent);
    let p = p.trim_end_matches('\\');
    c == p || c.strip_prefix(p).is_some_and(|r| r.starts_with('\\'))
}

/// First free `name`, `name (2)`, … in `dir`.
fn unique_target(dir: &Path, name: &str, is_dir: bool) -> PathBuf {
    let mut candidate = dir.join(name);
    let mut n = 2;
    while fs::symlink_metadata(&candidate).is_ok() {
        candidate = dir.join(numbered_name(name, is_dir, n));
        n += 1;
    }
    candidate
}

// ---------------------------------------------------------------------------
// list_dir
// ---------------------------------------------------------------------------

pub fn list_dir(path: &str, show_hidden: bool) -> Result<DirListing, String> {
    let dir = normalize_dir(path)?;
    let rd = fs::read_dir(&dir).map_err(|e| format!("Cannot read '{}': {e}", dir.display()))?;
    let mut entries = Vec::with_capacity(256);
    for e in rd.flatten() {
        let Ok(md) = e.metadata() else { continue };
        let name = e.file_name().to_string_lossy().into_owned();
        let entry = entry_from(&dir, name, &md);
        if !show_hidden && entry.hidden {
            continue;
        }
        entries.push(entry);
    }
    Ok(DirListing {
        parent: dir.parent().map(path_str),
        path: path_str(&dir),
        entries,
    })
}

// ---------------------------------------------------------------------------
// folder_tree
// ---------------------------------------------------------------------------

/// Subdirectories worth showing: real dirs, not reparse points, not hidden/system, not noise.
fn visible_subdirs(dir: &Path, rel: &str) -> Vec<(PathBuf, String, String)> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(dir) else { return out };
    for e in rd.flatten() {
        let Ok(md) = e.metadata() else { continue };
        let a = attrs(&md);
        if a & ATTR_DIRECTORY == 0 || a & (ATTR_REPARSE | ATTR_HIDDEN | ATTR_SYSTEM) != 0 {
            continue;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') && name != "." {
            // dot-folders are hidden by convention
            continue;
        }
        let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        if is_noise(&name.to_lowercase(), &child_rel.to_lowercase()) {
            continue;
        }
        out.push((e.path(), name, child_rel));
    }
    out
}

pub fn folder_tree(root: &str, max_depth: u32, max_folders: u32) -> Result<FolderTree, String> {
    let root = normalize_dir(root)?;
    let max_depth = if max_depth == 0 { 64 } else { max_depth.min(64) };
    let max_folders = if max_folders == 0 { 5000 } else { max_folders as usize };
    let mut folders = Vec::new();
    let mut truncated = false;
    let mut queue: VecDeque<(PathBuf, String, u32)> = VecDeque::new();
    queue.push_back((root.clone(), String::new(), 0));

    'outer: while let Some((dir, rel, depth)) = queue.pop_front() {
        for (path, _name, child_rel) in visible_subdirs(&dir, &rel) {
            if folders.len() >= max_folders {
                truncated = true;
                break 'outer;
            }
            folders.push(child_rel.clone());
            let child_depth = depth + 1;
            if child_depth < max_depth {
                queue.push_back((path, child_rel, child_depth));
            } else if !truncated && !visible_subdirs(&path, &child_rel).is_empty() {
                truncated = true;
            }
        }
    }
    folders.sort_by_cached_key(|f| f.to_lowercase().split('/').map(str::to_string).collect::<Vec<_>>());
    Ok(FolderTree { root: path_str(&root), folders, truncated })
}

// ---------------------------------------------------------------------------
// search_names
// ---------------------------------------------------------------------------

/// Recursive name search. Matches entries whose lowercase name contains `query` (empty = any),
/// whose extension is in `exts` (empty = any; files only), and that are folders if `dirs_only`.
pub fn search_names(
    root: &str,
    query: &str,
    exts: &[String],
    dirs_only: bool,
    max_results: u32,
) -> Result<Vec<Entry>, String> {
    let root = normalize_dir(root)?;
    let q = query.trim().to_lowercase();
    let exts: Vec<String> = exts.iter().map(|e| e.trim_start_matches('.').to_lowercase()).collect();
    let max_results = if max_results == 0 { 500 } else { (max_results as usize).min(10_000) };
    const MAX_VISITED: usize = 200_000;
    let mut results = Vec::new();
    let mut visited = 0usize;
    let mut stack: Vec<(PathBuf, String)> = vec![(root, String::new())];

    while let Some((dir, rel)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            visited += 1;
            if visited > MAX_VISITED {
                return Ok(results);
            }
            let Ok(md) = e.metadata() else { continue };
            let name = e.file_name().to_string_lossy().into_owned();
            let lname = name.to_lowercase();
            let a = attrs(&md);
            let is_dir = a & ATTR_DIRECTORY != 0;
            if is_dir {
                let child_rel = if rel.is_empty() { lname.clone() } else { format!("{rel}/{lname}") };
                if is_noise(&lname, &child_rel) {
                    continue;
                }
                if a & ATTR_REPARSE == 0 {
                    stack.push((e.path(), child_rel));
                }
            }
            let ext_ok = exts.is_empty()
                || (!is_dir
                    && lname
                        .rfind('.')
                        .filter(|&i| i > 0)
                        .is_some_and(|i| exts.iter().any(|x| *x == lname[i + 1..])));
            if (!dirs_only || is_dir) && ext_ok && lname.contains(&q) {
                results.push(entry_from(&dir, name, &md));
                if results.len() >= max_results {
                    return Ok(results);
                }
            }
        }
    }
    Ok(results)
}

// ---------------------------------------------------------------------------
// create / rename / trash
// ---------------------------------------------------------------------------

pub fn create_folder(parent: &str, name: &str) -> Result<String, String> {
    let parent = normalize_dir(parent)?;
    let name = name.trim();
    validate_name(name)?;
    let target = parent.join(name);
    if fs::symlink_metadata(&target).is_ok() {
        return Err(format!("An item named '{name}' already exists"));
    }
    fs::create_dir(&target).map_err(|e| format!("Could not create folder: {e}"))?;
    Ok(path_str(&target))
}

pub fn rename_entry(path: &str, new_name: &str) -> Result<String, String> {
    let src = normalize_item(path)?;
    let parent = src.parent().ok_or("Cannot rename a drive root")?.to_path_buf();
    let new_name = new_name.trim();
    validate_name(new_name)?;
    let old_name = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let target = parent.join(new_name);
    if old_name == new_name {
        return Ok(path_str(&src));
    }
    if old_name.to_lowercase() == new_name.to_lowercase() {
        // Case-only rename: go through a temporary name.
        let tmp = unique_target(&parent, &format!("{old_name}.lumen-tmp"), true);
        fs::rename(&src, &tmp).map_err(|e| format!("Could not rename: {e}"))?;
        if let Err(e) = fs::rename(&tmp, &target) {
            let _ = fs::rename(&tmp, &src);
            return Err(format!("Could not rename: {e}"));
        }
        return Ok(path_str(&target));
    }
    if fs::symlink_metadata(&target).is_ok() {
        return Err(format!("An item named '{new_name}' already exists"));
    }
    fs::rename(&src, &target).map_err(|e| format!("Could not rename: {e}"))?;
    Ok(path_str(&target))
}

pub fn delete_to_trash(paths: &[String]) -> OpResult {
    let mut done = 0;
    let mut failed = Vec::new();
    for p in paths {
        let path = Path::new(p);
        if fs::symlink_metadata(path).is_err() {
            failed.push(OpFailure { item: p.clone(), error: "Item does not exist".into() });
            continue;
        }
        match trash::delete(path) {
            Ok(()) => done += 1,
            Err(e) => failed.push(OpFailure { item: p.clone(), error: format!("Could not move to Recycle Bin: {e}") }),
        }
    }
    OpResult { done, failed }
}

// ---------------------------------------------------------------------------
// copy / move
// ---------------------------------------------------------------------------

/// Iterative recursive copy. Fails on the first error; refuses links/junctions inside.
fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), String> {
    let mut stack = vec![(src.to_path_buf(), dst.to_path_buf())];
    while let Some((s, d)) = stack.pop() {
        fs::create_dir(&d).map_err(|e| format!("Could not create '{}': {e}", d.display()))?;
        let rd = fs::read_dir(&s).map_err(|e| format!("Could not read '{}': {e}", s.display()))?;
        for e in rd {
            let e = e.map_err(|e| e.to_string())?;
            let md = e.metadata().map_err(|e| e.to_string())?;
            let a = attrs(&md);
            let from = e.path();
            let to = d.join(e.file_name());
            if a & ATTR_DIRECTORY != 0 {
                if a & ATTR_REPARSE != 0 {
                    return Err(format!("Folder contains a link or junction that can't be copied: {}", from.display()));
                }
                stack.push((from, to));
            } else {
                fs::copy(&from, &to).map_err(|e| format!("Could not copy '{}': {e}", from.display()))?;
            }
        }
    }
    Ok(())
}

fn copy_item(src: &Path, dst: &Path, is_dir: bool) -> Result<(), String> {
    if is_dir {
        copy_dir_all(src, dst)
    } else {
        fs::copy(src, dst).map(|_| ()).map_err(|e| format!("Could not copy: {e}"))
    }
}

fn transfer(paths: &[String], dest_dir: &str, is_move: bool) -> Result<OpResult, String> {
    let dest = normalize_dir(dest_dir)?;
    let mut done = 0;
    let mut failed = Vec::new();
    for p in paths {
        let src = match normalize_item(p) {
            Ok(s) => s,
            Err(e) => {
                failed.push(OpFailure { item: p.clone(), error: e });
                continue;
            }
        };
        let Some(name) = src.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            failed.push(OpFailure { item: p.clone(), error: "Cannot copy or move a drive root".into() });
            continue;
        };
        let md = match fs::symlink_metadata(&src) {
            Ok(m) => m,
            Err(e) => {
                failed.push(OpFailure { item: p.clone(), error: e.to_string() });
                continue;
            }
        };
        let is_link = attrs(&md) & ATTR_REPARSE != 0 || md.file_type().is_symlink();
        let is_dir = attrs(&md) & ATTR_DIRECTORY != 0 || md.is_dir();
        if is_dir && is_link && !is_move {
            failed.push(OpFailure { item: p.clone(), error: "Copying links or junctions is not supported".into() });
            continue;
        }
        let canonical = dunce::canonicalize(&src).unwrap_or_else(|_| src.clone());
        if is_dir && (is_within(&dest, &src) || is_within(&dest, &canonical)) {
            failed.push(OpFailure { item: p.clone(), error: "Cannot copy or move a folder into itself".into() });
            continue;
        }
        let same_parent = src.parent().is_some_and(|par| lower_path(par) == lower_path(&dest));
        if is_move && same_parent {
            done += 1; // already there
            continue;
        }
        let target = unique_target(&dest, &name, is_dir);
        let res = if is_move {
            match fs::rename(&src, &target) {
                Ok(()) => Ok(()),
                Err(e) if e.raw_os_error() == Some(17) && is_link => {
                    Err(format!("Links and junctions can't be moved to another drive: {e}"))
                }
                Err(e) if e.raw_os_error() == Some(17) => {
                    // ERROR_NOT_SAME_DEVICE: copy, then delete source only after full success.
                    match copy_item(&src, &target, is_dir) {
                        Ok(()) => {
                            let del = if is_dir { fs::remove_dir_all(&src) } else { fs::remove_file(&src) };
                            del.map_err(|e| format!("Copied, but could not remove the original: {e}"))
                        }
                        Err(e) => {
                            // clean up partial copy
                            if is_dir {
                                let _ = fs::remove_dir_all(&target);
                            } else {
                                let _ = fs::remove_file(&target);
                            }
                            Err(e)
                        }
                    }
                }
                Err(e) => Err(format!("Could not move: {e}")),
            }
        } else {
            copy_item(&src, &target, is_dir)
        };
        match res {
            Ok(()) => done += 1,
            Err(error) => failed.push(OpFailure { item: p.clone(), error }),
        }
    }
    Ok(OpResult { done, failed })
}

pub fn copy_entries(paths: &[String], dest_dir: &str) -> Result<OpResult, String> {
    transfer(paths, dest_dir, false)
}

pub fn move_entries(paths: &[String], dest_dir: &str) -> Result<OpResult, String> {
    transfer(paths, dest_dir, true)
}

// ---------------------------------------------------------------------------
// text preview
// ---------------------------------------------------------------------------

pub fn read_text_preview(path: &str, max_bytes: u32) -> Result<TextPreview, String> {
    const CAP: u64 = 2 * 1024 * 1024;
    let max = if max_bytes == 0 { 256 * 1024 } else { (max_bytes as u64).min(CAP) };
    let p = normalize(path)?;
    let f = fs::File::open(&p).map_err(|e| format!("Cannot open file: {e}"))?;
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = Vec::with_capacity(max.min(len.max(1)) as usize);
    f.take(max).read_to_end(&mut buf).map_err(|e| format!("Cannot read file: {e}"))?;
    let truncated = len > buf.len() as u64;
    Ok(decode_preview(&buf, truncated))
}

fn decode_preview(buf: &[u8], truncated: bool) -> TextPreview {
    let utf16 = |bytes: &[u8], le: bool| -> String {
        let units = bytes.chunks_exact(2).map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) });
        char::decode_utf16(units).map(|r| r.unwrap_or('\u{FFFD}')).collect()
    };
    if let Some(rest) = buf.strip_prefix(&[0xFF, 0xFE]) {
        return TextPreview { text: utf16(rest, true), truncated, binary: false };
    }
    if let Some(rest) = buf.strip_prefix(&[0xFE, 0xFF]) {
        return TextPreview { text: utf16(rest, false), truncated, binary: false };
    }
    let head = &buf[..buf.len().min(8192)];
    if head.contains(&0) {
        return TextPreview { text: String::new(), truncated: false, binary: true };
    }
    let mut body = buf.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(buf);
    if truncated {
        // Drop an incomplete multibyte sequence at the cut point.
        if let Err(e) = std::str::from_utf8(body) {
            if e.error_len().is_none() {
                body = &body[..e.valid_up_to()];
            }
        }
    }
    TextPreview { text: String::from_utf8_lossy(body).into_owned(), truncated, binary: false }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_decoding() {
        let p = decode_preview(b"\xEF\xBB\xBFhello", false);
        assert_eq!(p.text, "hello");
        let p = decode_preview(&[0xFF, 0xFE, b'h', 0, b'i', 0], false);
        assert_eq!(p.text, "hi");
        assert!(!p.binary);
        let p = decode_preview(b"ab\0cd", false);
        assert!(p.binary);
        // "é" = C3 A9, cut in the middle
        let p = decode_preview(b"abc\xC3", true);
        assert_eq!(p.text, "abc");
    }

    #[test]
    fn within_checks() {
        assert!(is_within(Path::new(r"C:\a\b"), Path::new(r"C:\A")));
        assert!(is_within(Path::new(r"C:\a"), Path::new(r"C:\a")));
        assert!(!is_within(Path::new(r"C:\ab"), Path::new(r"C:\a")));
        assert!(is_within(Path::new(r"C:\a"), Path::new(r"C:\")));
        assert!(is_within(Path::new(r"D:\Docs"), Path::new(r"D:\")));
    }

    #[test]
    fn search_filters() {
        let base = std::env::temp_dir().join(format!("lumen_search_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("Videos/mp4 stuff")).unwrap();
        fs::write(base.join("Videos/clip.MP4"), b"x").unwrap();
        fs::write(base.join("song.mp3"), b"x").unwrap();
        fs::write(base.join(".mp4"), b"x").unwrap();
        let root = path_str(&base);
        let names = |q: &str, exts: &[&str], dirs: bool| {
            let exts: Vec<String> = exts.iter().map(|s| s.to_string()).collect();
            let mut v: Vec<String> = search_names(&root, q, &exts, dirs, 0).unwrap().into_iter().map(|e| e.name).collect();
            v.sort();
            v
        };
        assert_eq!(names("", &["mp4"], false), ["clip.MP4"]);
        assert_eq!(names("", &["mp3", ".MP4"], false), ["clip.MP4", "song.mp3"]);
        assert_eq!(names("mp4", &[], true), ["mp4 stuff"]);
        assert_eq!(names("", &[], true), ["Videos", "mp4 stuff"]);
        assert_eq!(names("", &[], false).len(), 5);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn copy_move_roundtrip() {
        let base = std::env::temp_dir().join(format!("lumen_fsops_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("src/sub")).unwrap();
        fs::write(base.join("src/sub/f.txt"), b"x").unwrap();
        fs::create_dir_all(base.join("dst")).unwrap();
        let s = path_str(&base.join("src"));
        let d = path_str(&base.join("dst"));
        let r = copy_entries(std::slice::from_ref(&s), &d).unwrap();
        assert_eq!(r.done, 1);
        let r = copy_entries(std::slice::from_ref(&s), &d).unwrap();
        assert_eq!(r.done, 1);
        assert!(base.join("dst/src (2)/sub/f.txt").exists());
        // into itself
        let r = move_entries(std::slice::from_ref(&s), &path_str(&base.join("src/sub"))).unwrap();
        assert_eq!(r.failed.len(), 1);
        let r = move_entries(std::slice::from_ref(&s), &d).unwrap();
        assert_eq!(r.done, 1);
        assert!(base.join("dst/src (3)/sub/f.txt").exists());
        // rename case-only
        let np = rename_entry(&path_str(&base.join("dst/src (3)")), "SRC (3)").unwrap();
        assert!(np.ends_with("SRC (3)"));
        assert!(create_folder(&d, "CON").is_err());
        assert!(create_folder(&d, "SRC (3)").is_err());
        let _ = fs::remove_dir_all(&base);
    }
}
