//! AI organize-plan parsing, validation and execution.
//!
//! The plan JSON comes from an external AI pasted by the user, so everything
//! here treats it as hostile input. Validation is a pure function over an
//! [`FsSnapshot`], which makes it unit-testable; execution re-validates.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::fs_ops::is_within;
use crate::model::{OpFailure, OpResult, PlanPreview, PlannedMove, RejectedMove};

pub const MAX_MOVES: usize = 10_000;
const MAX_JOURNALS: usize = 20;

// ---------------------------------------------------------------------------
// Name validation (shared with create_folder / rename_entry)
// ---------------------------------------------------------------------------

/// Validates a single Windows path segment. Returns a human-readable reason on failure.
pub fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Name is empty".into());
    }
    if name == "." || name == ".." {
        return Err("'.' and '..' are not allowed".into());
    }
    if name.chars().count() > 255 {
        return Err("Name is too long (max 255 characters)".into());
    }
    if let Some(c) = name
        .chars()
        .find(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\') || (*c as u32) < 32)
    {
        return Err(if (c as u32) < 32 {
            "Name contains a control character".into()
        } else {
            format!("Name contains an invalid character '{c}'")
        });
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Err("Name cannot end with a dot or space".into());
    }
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');
    let upper = stem.to_uppercase();
    let reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ((upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.chars().count() == 4
            && matches!(upper.chars().nth(3), Some('1'..='9' | '¹' | '²' | '³')));
    if reserved {
        return Err(format!("'{stem}' is a reserved Windows name"));
    }
    Ok(())
}

/// `name (2).ext` style candidate. Folders and dot-files get the suffix at the end.
pub fn numbered_name(name: &str, is_dir: bool, n: u32) -> String {
    if !is_dir {
        if let Some(idx) = name.rfind('.') {
            if idx > 0 {
                return format!("{} ({}){}", &name[..idx], n, &name[idx..]);
            }
        }
    }
    format!("{name} ({n})")
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/// One plan item as received (before validation).
#[derive(Debug, Clone)]
pub enum RawItem {
    Ok { file: String, to: String, reason: Option<String>, rename: Option<String> },
    /// Malformed item: (best-effort file, best-effort to, reason)
    Bad { file: String, to: String, reason: String },
}

fn strip_fences(s: &str) -> &str {
    let s = s.trim();
    if let Some(start) = s.find("```") {
        let after = &s[start + 3..];
        // skip language tag line
        let body_start = after.find('\n').map(|i| i + 1).unwrap_or(after.len());
        let body = &after[body_start..];
        if let Some(end) = body.find("```") {
            return body[..end].trim();
        }
        return body.trim();
    }
    s
}

fn extract_between(s: &str, open: char, close: char) -> Option<&str> {
    let a = s.find(open)?;
    let b = s.rfind(close)?;
    (b > a).then(|| &s[a..=b])
}

fn str_field(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<Result<String, ()>> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            return Some(match v {
                Value::String(s) => Ok(s.clone()),
                _ => Err(()),
            });
        }
    }
    None
}

pub fn parse_plan(raw: &str) -> Result<Vec<RawItem>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("The pasted plan is empty.".into());
    }
    let body = strip_fences(trimmed);
    let value: Value = match serde_json::from_str::<Value>(body) {
        Ok(v) => v,
        Err(first_err) => {
            let mut found = None;
            'search: for text in [body, trimmed] {
                // Try whichever bracket appears first in the text.
                let mut pairs = [('{', '}'), ('[', ']')];
                if text.find('[').unwrap_or(usize::MAX) < text.find('{').unwrap_or(usize::MAX) {
                    pairs.swap(0, 1);
                }
                for (o, c) in pairs {
                    if let Some(sub) = extract_between(text, o, c) {
                        if let Ok(v) = serde_json::from_str::<Value>(sub) {
                            if v.is_array() || v.is_object() {
                                found = Some(v);
                                break 'search;
                            }
                        }
                    }
                }
            }
            match found {
                Some(v) => v,
                None => return Err(format!("Could not parse the plan as JSON: {first_err}")),
            }
        }
    };

    let items = match value {
        Value::Array(a) => a,
        Value::Object(mut o) => {
            let key = ["moves", "plan", "items"].into_iter().find(|k| o.get(*k).is_some_and(Value::is_array));
            match key.and_then(|k| o.remove(k)) {
                Some(Value::Array(a)) => a,
                _ => return Err("The plan JSON must be an object with a \"moves\" array, or an array of moves.".into()),
            }
        }
        _ => return Err("The plan JSON must be an object with a \"moves\" array, or an array of moves.".into()),
    };

    Ok(items
        .into_iter()
        .map(|item| {
            let Value::Object(obj) = item else {
                return RawItem::Bad { file: String::new(), to: String::new(), reason: "Plan item is not an object".into() };
            };
            let file = str_field(&obj, &["file", "name", "source"]);
            let to = str_field(&obj, &["to", "folder", "destination", "dest"]);
            let reason = match obj.get("reason") {
                Some(Value::String(s)) => Some(s.clone()),
                _ => None,
            };
            let rename = match str_field(&obj, &["rename", "new_name", "newName"]) {
                Some(Ok(s)) if !s.trim().is_empty() => Some(s),
                _ => None,
            };
            match (file, to) {
                (Some(Ok(file)), Some(Ok(to))) => RawItem::Ok { file, to, reason, rename },
                (f, t) => {
                    let fs = f.and_then(Result::ok).unwrap_or_default();
                    let ts = t.as_ref().and_then(|r| r.clone().ok()).unwrap_or_default();
                    let why = if fs.is_empty() {
                        "Plan item is missing a string \"file\""
                    } else {
                        "Plan item is missing a string \"to\""
                    };
                    RawItem::Bad { file: fs, to: ts, reason: why.into() }
                }
            }
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Filesystem snapshot
// ---------------------------------------------------------------------------

/// Read-only view of the filesystem under the plan root.
pub trait FsSnapshot {
    /// Children of the directory at `rel` (forward-slash relative path, "" = root)
    /// as `(real name, is_dir)`. Empty if the directory doesn't exist.
    fn children(&mut self, rel: &str) -> Vec<(String, bool)>;
}

/// Real filesystem snapshot with per-directory caching.
pub struct DiskSnapshot {
    root: PathBuf,
    cache: HashMap<String, Vec<(String, bool)>>,
}

impl DiskSnapshot {
    pub fn new(root: PathBuf) -> Self {
        Self { root, cache: HashMap::new() }
    }
}

impl FsSnapshot for DiskSnapshot {
    fn children(&mut self, rel: &str) -> Vec<(String, bool)> {
        if let Some(c) = self.cache.get(rel) {
            return c.clone();
        }
        let dir = rel_to_path(&self.root, rel);
        let mut out = Vec::new();
        if let Ok(rd) = fs::read_dir(&dir) {
            for e in rd.flatten() {
                let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false) || is_dir_attr(&e);
                out.push((e.file_name().to_string_lossy().into_owned(), is_dir));
            }
        }
        self.cache.insert(rel.to_string(), out.clone());
        out
    }
}

#[cfg(windows)]
fn is_dir_attr(e: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    e.metadata().map(|m| m.file_attributes() & 0x10 != 0).unwrap_or(false)
}
#[cfg(not(windows))]
fn is_dir_attr(_e: &fs::DirEntry) -> bool {
    false
}

pub fn rel_to_path(root: &Path, rel: &str) -> PathBuf {
    let mut p = root.to_path_buf();
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        p.push(seg);
    }
    p
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/// Normalizes and checks a destination. Ok(segments) — empty = root.
fn normalize_to(raw: &str) -> Result<Vec<String>, String> {
    let t = raw.trim();
    if t.contains(':') {
        return Err("Destination must be a relative path (no drive letters or ':')".into());
    }
    let starts_abs = t.starts_with('/') || t.starts_with('\\');
    let mut s = t.replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    let segs: Vec<String> = s.split('/').filter(|x| !x.is_empty()).map(str::to_string).collect();
    if segs.len() == 1 && segs[0] == "." {
        return Ok(Vec::new());
    }
    if starts_abs && !segs.is_empty() {
        return Err("Destination must be a relative path, not an absolute one".into());
    }
    for seg in &segs {
        if seg == "." || seg == ".." {
            return Err("Destination may not contain '.' or '..' segments".into());
        }
        validate_name(seg).map_err(|e| format!("Invalid folder name '{seg}': {e}"))?;
    }
    if segs.len() > 32 {
        return Err("Destination is nested too deeply".into());
    }
    Ok(segs)
}

struct Candidate {
    file: String, // real name
    to_segs: Vec<String>,
    raw_to: String,
    reason: Option<String>,
    /// Validated new name (extension preserved), if the AI proposed one.
    rename: Option<String>,
}

/// Validates an AI-proposed new name. Files keep their extension: if the new
/// name doesn't end with it, it is appended. Returns None for "no real rename".
fn resolve_rename(file: &str, is_dir: bool, rename: Option<String>) -> Result<Option<String>, String> {
    let Some(raw) = rename else { return Ok(None) };
    let mut name = raw.trim().to_string();
    if name.contains('/') || name.contains('\\') {
        return Err("New name must not contain path separators".into());
    }
    if !is_dir {
        if let Some(i) = file.rfind('.').filter(|&i| i > 0) {
            let ext = &file[i..];
            if !name.to_lowercase().ends_with(&ext.to_lowercase()) || name.len() == ext.len() {
                name.push_str(ext);
            }
        }
    }
    validate_name(&name).map_err(|e| format!("Invalid new name: {e}"))?;
    Ok((name != file).then_some(name))
}

pub fn build_plan(snap: &mut dyn FsSnapshot, files: &[String], items: Vec<RawItem>) -> PlanPreview {
    let mut rejected = Vec::new();
    let mut unchanged = Vec::new();

    // Selection: lowercase -> real name
    let selection: HashMap<String, String> = files.iter().map(|f| (f.to_lowercase(), f.clone())).collect();
    let root_children = snap.children("");
    let root_map: HashMap<String, (String, bool)> =
        root_children.iter().map(|(n, d)| (n.to_lowercase(), (n.clone(), *d))).collect();

    let mut claimed: HashSet<String> = HashSet::new();
    let mut candidates: Vec<Candidate> = Vec::new();

    for (idx, item) in items.into_iter().enumerate() {
        let (file, raw_to, reason, rename) = match item {
            RawItem::Bad { file, to, reason } => {
                let key = file.trim().to_lowercase();
                let file = match selection.get(&key) {
                    Some(real) if claimed.insert(key) => real.clone(),
                    _ => file,
                };
                rejected.push(RejectedMove { file, to, reason });
                continue;
            }
            RawItem::Ok { file, to, reason, rename } => (file, to, reason, rename),
        };
        if idx >= MAX_MOVES {
            rejected.push(RejectedMove { file, to: raw_to, reason: "Plan exceeds the 10,000 move limit".into() });
            continue;
        }
        let file_trim = file.trim();
        if file_trim.contains('/') || file_trim.contains('\\') {
            rejected.push(RejectedMove { file, to: raw_to, reason: "File name must not contain path separators".into() });
            continue;
        }
        if let Err(e) = validate_name(file_trim) {
            rejected.push(RejectedMove { file, to: raw_to, reason: format!("Invalid file name: {e}") });
            continue;
        }
        let key = file_trim.to_lowercase();
        let Some(real) = selection.get(&key).cloned() else {
            rejected.push(RejectedMove { file, to: raw_to, reason: "Not one of the selected items".into() });
            continue;
        };
        if !claimed.insert(key.clone()) {
            rejected.push(RejectedMove { file: real, to: raw_to, reason: "Listed more than once in the plan".into() });
            continue;
        }
        let segs = match normalize_to(&raw_to) {
            Ok(s) => s,
            Err(e) => {
                rejected.push(RejectedMove { file: real, to: raw_to, reason: e });
                continue;
            }
        };
        let is_dir = root_map.get(&key).map(|(_, d)| *d).unwrap_or(false);
        let rename = match resolve_rename(&real, is_dir, rename) {
            Ok(r) => r,
            Err(e) => {
                rejected.push(RejectedMove { file: real, to: raw_to, reason: e });
                continue;
            }
        };
        if segs.is_empty() && rename.is_none() {
            unchanged.push(real);
            continue;
        }
        if segs.first().is_some_and(|s| s.to_lowercase() == key) {
            rejected.push(RejectedMove { file: real, to: raw_to, reason: "Cannot move an item into itself".into() });
            continue;
        }
        candidates.push(Candidate { file: real, to_segs: segs, raw_to, reason, rename });
    }

    // Second pass: destinations may not go through another item being moved.
    let movers: HashSet<String> = candidates.iter().map(|c| c.file.to_lowercase()).collect();

    let mut moves = Vec::new();
    // canonical casing for not-yet-existing folders: lower rel -> real rel
    let mut new_casing: HashMap<String, String> = HashMap::new();
    // names taken per destination (lower rel) -> lowercase names
    let mut taken: HashMap<String, HashSet<String>> = HashMap::new();

    for c in candidates {
        if c.to_segs.first().is_some_and(|s| movers.contains(&s.to_lowercase())) {
            rejected.push(RejectedMove {
                file: c.file,
                to: c.raw_to,
                reason: "Destination is inside another item that is also being moved".into(),
            });
            continue;
        }
        // Resolve existing casing segment by segment.
        let mut rel = String::new();
        let mut exists = true;
        let mut conflict = None;
        for seg in &c.to_segs {
            let next = if exists {
                let kids = snap.children(&rel);
                match kids.iter().find(|(n, _)| n.to_lowercase() == seg.to_lowercase()) {
                    Some((n, true)) => n.clone(),
                    Some((n, false)) => {
                        conflict = Some(format!("'{n}' already exists as a file"));
                        break;
                    }
                    None => {
                        exists = false;
                        seg.clone()
                    }
                }
            } else {
                seg.clone()
            };
            let joined = if rel.is_empty() { next } else { format!("{rel}/{next}") };
            rel = if exists {
                joined
            } else {
                new_casing.entry(joined.to_lowercase()).or_insert(joined).clone()
            };
        }
        if let Some(reason) = conflict {
            rejected.push(RejectedMove { file: c.file, to: c.raw_to, reason });
            continue;
        }

        let is_dir = root_map.get(&c.file.to_lowercase()).map(|(_, d)| *d).unwrap_or(false);
        let rel_key = rel.to_lowercase();
        let names = taken.entry(rel_key).or_insert_with(|| {
            if exists {
                snap.children(&rel).into_iter().map(|(n, _)| n.to_lowercase()).collect()
            } else {
                HashSet::new()
            }
        });
        let base = c.rename.clone().unwrap_or_else(|| c.file.clone());
        let own = c.file.to_lowercase();
        // Renaming in place: the item's own current name doesn't block a case-only change.
        let blocked = |names: &HashSet<String>, n: &str| {
            let n = n.to_lowercase();
            names.contains(&n) && !(rel.is_empty() && n == own)
        };
        let mut final_name = base.clone();
        let mut n = 2;
        while blocked(names, &final_name) {
            final_name = numbered_name(&base, is_dir, n);
            n += 1;
        }
        names.insert(final_name.to_lowercase());
        moves.push(PlannedMove {
            file: c.file,
            to: rel,
            reason: c.reason,
            new_folder: !exists,
            final_name,
            rename: c.rename,
        });
    }

    let unassigned = files.iter().filter(|f| !claimed.contains(&f.to_lowercase())).cloned().collect();
    PlanPreview { moves, rejected, unassigned, unchanged }
}

// ---------------------------------------------------------------------------
// Journal + execution
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
pub struct JournalMove {
    pub from_abs: String,
    pub to_abs: String,
    /// Intermediate step through a temporary name (batch rename swaps/chains).
    /// Undone like any move but not counted, and silently skipped if never reached.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hop: bool,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct Journal {
    pub moves: Vec<JournalMove>,
    pub created_dirs: Vec<String>,
}

fn journal_files(dir: &Path) -> Vec<(u32, PathBuf)> {
    let mut v: Vec<(u32, PathBuf)> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let n = name.strip_suffix(".json")?.parse::<u32>().ok()?;
            Some((n, e.path()))
        })
        .collect();
    v.sort_by_key(|(n, _)| *n);
    v
}

pub fn push_journal(dir: &Path, j: &Journal) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let files = journal_files(dir);
    let next = files.last().map(|(n, _)| n + 1).unwrap_or(1);
    let path = dir.join(format!("{next:04}.json"));
    let data = serde_json::to_vec_pretty(j).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{next:04}.tmp"));
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    let all = journal_files(dir);
    if all.len() > MAX_JOURNALS {
        for (_, p) in &all[..all.len() - MAX_JOURNALS] {
            let _ = fs::remove_file(p);
        }
    }
    Ok(())
}

/// Validates `moves` against the filesystem again and executes the accepted ones.
/// Each move is `(file, to, rename)`.
pub fn apply_moves(
    root: &Path,
    moves: Vec<(String, String, Option<String>)>,
    journal_dir: &Path,
) -> Result<OpResult, String> {
    let root = dunce::canonicalize(root).map_err(|e| format!("Cannot open folder '{}': {e}", root.display()))?;
    if !root.is_dir() {
        return Err(format!("Not a folder: {}", root.display()));
    }
    let files: Vec<String> = moves.iter().map(|(f, _, _)| f.clone()).collect();
    let items = moves.into_iter().map(|(file, to, rename)| RawItem::Ok { file, to, reason: None, rename }).collect();
    let mut snap = DiskSnapshot::new(root.clone());
    let preview = build_plan(&mut snap, &files, items);

    let mut failed: Vec<OpFailure> = preview
        .rejected
        .iter()
        .map(|r| OpFailure { item: r.file.clone(), error: r.reason.clone() })
        .collect();
    let mut journal = Journal::default();
    let mut done = 0u32;

    for m in &preview.moves {
        let src = root.join(&m.file);
        if src.parent() != Some(root.as_path()) {
            failed.push(OpFailure { item: m.file.clone(), error: "Invalid file name".into() });
            continue;
        }
        if fs::symlink_metadata(&src).is_err() {
            failed.push(OpFailure { item: m.file.clone(), error: "Item no longer exists".into() });
            continue;
        }
        let dst_dir = rel_to_path(&root, &m.to);
        // record which dirs will be created
        let mut to_create = Vec::new();
        let mut p = dst_dir.clone();
        while p != root && !p.exists() {
            to_create.push(p.clone());
            match p.parent() {
                Some(par) => p = par.to_path_buf(),
                None => break,
            }
        }
        if let Err(e) = fs::create_dir_all(&dst_dir) {
            failed.push(OpFailure { item: m.file.clone(), error: format!("Could not create folder '{}': {e}", m.to) });
            continue;
        }
        for d in to_create.into_iter().rev() {
            journal.created_dirs.push(d.to_string_lossy().into_owned());
        }
        // Escape check: destination must stay under root (junctions could point elsewhere).
        match dunce::canonicalize(&dst_dir) {
            Ok(c) => {
                if (c == root && !m.to.is_empty()) || !is_within(&c, &root) {
                    failed.push(OpFailure { item: m.file.clone(), error: "Destination resolves outside the folder".into() });
                    continue;
                }
            }
            Err(e) => {
                failed.push(OpFailure { item: m.file.clone(), error: e.to_string() });
                continue;
            }
        }
        let is_dir = src.is_dir();
        let base = m.rename.clone().unwrap_or_else(|| m.file.clone());
        let mut final_name = m.final_name.clone();
        let mut n = 2;
        while fs::symlink_metadata(dst_dir.join(&final_name)).is_ok()
            && !(dst_dir == root && final_name.to_lowercase() == m.file.to_lowercase())
        {
            final_name = numbered_name(&base, is_dir, n);
            n += 1;
        }
        let dst = dst_dir.join(&final_name);
        match fs::rename(&src, &dst) {
            Ok(()) => {
                done += 1;
                journal.moves.push(JournalMove {
                    from_abs: src.to_string_lossy().into_owned(),
                    to_abs: dst.to_string_lossy().into_owned(),
                    hop: false,
                });
            }
            Err(e) => failed.push(OpFailure { item: m.file.clone(), error: e.to_string() }),
        }
    }

    if !journal.moves.is_empty() || !journal.created_dirs.is_empty() {
        if let Err(e) = push_journal(journal_dir, &journal) {
            failed.push(OpFailure { item: String::new(), error: format!("Undo journal could not be saved: {e}") });
        }
    }
    Ok(OpResult { done, failed })
}

/// Reverses the newest journal in `journal_dir`.
pub fn undo_last(journal_dir: &Path) -> Result<OpResult, String> {
    let files = journal_files(journal_dir);
    let Some((_, path)) = files.last() else {
        return Ok(OpResult { done: 0, failed: vec![] });
    };
    let data = fs::read(path).map_err(|e| format!("Could not read undo journal: {e}"))?;
    let journal: Journal = match serde_json::from_slice(&data) {
        Ok(j) => j,
        Err(e) => {
            let _ = fs::remove_file(path);
            return Err(format!("Undo journal is corrupt: {e}"));
        }
    };
    let mut done = 0;
    let mut failed = Vec::new();
    for m in journal.moves.iter().rev() {
        let from = Path::new(&m.from_abs);
        let to = Path::new(&m.to_abs);
        if m.hop && fs::symlink_metadata(to).is_err() {
            continue;
        }
        let case_only = m.from_abs.to_lowercase() == m.to_abs.to_lowercase();
        if !case_only && fs::symlink_metadata(from).is_ok() {
            failed.push(OpFailure { item: m.from_abs.clone(), error: "Original location is occupied".into() });
            continue;
        }
        if fs::symlink_metadata(to).is_err() {
            failed.push(OpFailure { item: m.from_abs.clone(), error: format!("Item no longer exists at {}", m.to_abs) });
            continue;
        }
        if let Some(parent) = from.parent() {
            let _ = fs::create_dir_all(parent);
        }
        match fs::rename(to, from) {
            Ok(()) if m.hop => {}
            Ok(()) => done += 1,
            Err(e) => failed.push(OpFailure { item: m.from_abs.clone(), error: e.to_string() }),
        }
    }
    let mut dirs: Vec<&String> = journal.created_dirs.iter().collect();
    dirs.sort_by_key(|d| std::cmp::Reverse(Path::new(d).components().count()));
    for d in dirs {
        let _ = fs::remove_dir(d); // only removes if empty
    }
    let _ = fs::remove_file(path);
    Ok(OpResult { done, failed })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!(
                "lumen_test_{}_{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            TempDir(p)
        }
        fn file(&self, rel: &str) {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, b"x").unwrap();
        }
        fn dir(&self, rel: &str) {
            fs::create_dir_all(self.0.join(rel)).unwrap();
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sel(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    fn preview(t: &TempDir, files: &[&str], raw: &str) -> PlanPreview {
        let items = parse_plan(raw).unwrap();
        let mut snap = DiskSnapshot::new(t.0.clone());
        build_plan(&mut snap, &sel(files), items)
    }

    fn rejected_reason<'a>(p: &'a PlanPreview, file: &str) -> &'a str {
        &p.rejected.iter().find(|r| r.file == file).expect("not rejected").reason
    }

    #[test]
    fn fence_json() {
        let r = parse_plan("```json\n{\"moves\":[{\"file\":\"a.txt\",\"to\":\"Docs\"}]}\n```").unwrap();
        assert_eq!(r.len(), 1);
    }

    #[test]
    fn fence_plain_and_prose() {
        let raw = "Here is the plan:\n```\n{\"moves\":[{\"file\":\"a.txt\",\"to\":\"Docs\"}]}\n```\nHope it helps!";
        assert_eq!(parse_plan(raw).unwrap().len(), 1);
        let raw2 = "Sure! {\"moves\":[{\"file\":\"a.txt\",\"to\":\"Docs\"}]} Let me know.";
        assert_eq!(parse_plan(raw2).unwrap().len(), 1);
    }

    #[test]
    fn prose_around_bare_array_and_one_line_fence() {
        let r = parse_plan(r#"Sure: [{"file":"a","to":"b"}] done"#).unwrap();
        assert_eq!(r.len(), 1);
        assert!(matches!(&r[0], RawItem::Ok { .. }));
        let r = parse_plan(r#"```{"moves":[{"file":"a","to":"b"}]}```"#).unwrap();
        assert_eq!(r.len(), 1);
    }

    #[test]
    fn malformed_item_claims_file() {
        let t = TempDir::new();
        let p = preview(&t, &["a.txt"], r#"[{"file":"a.txt"},{"file":"a.txt","to":"X"}]"#);
        assert!(p.unassigned.is_empty());
        assert!(p.moves.is_empty());
        assert_eq!(p.rejected.len(), 2);
    }

    #[test]
    fn apply_rejects_bad_file_names() {
        let t = TempDir::new();
        let jd = TempDir::new();
        t.dir("inner");
        t.file("inner/keep.txt");
        let r = apply_moves(
            &t.0.join("inner"),
            vec![("..".into(), "X".into(), None), (".".into(), "X".into(), None), ("D:x.txt".into(), "X".into(), None), ("C:\\Windows".into(), "X".into(), None)],
            &jd.0,
        )
        .unwrap();
        assert_eq!(r.done, 0);
        assert_eq!(r.failed.len(), 4);
        assert!(!t.0.join("inner/X").exists());
        assert!(t.0.join("inner/keep.txt").exists());
    }

    #[test]
    fn bare_array_and_alt_keys() {
        let raw = r#"[{"name":"a.txt","folder":"X"},{"source":"b.txt","destination":"Y"},{"file":"c.txt","dest":"Z","reason":"r"}]"#;
        let items = parse_plan(raw).unwrap();
        assert_eq!(items.len(), 3);
        for i in &items {
            assert!(matches!(i, RawItem::Ok { .. }));
        }
        let t = TempDir::new();
        let p = preview(&t, &["a.txt", "b.txt", "c.txt"], raw);
        assert_eq!(p.moves.len(), 3);
        assert_eq!(p.moves[2].reason.as_deref(), Some("r"));
    }

    #[test]
    fn parse_failure_is_error() {
        let e = parse_plan("not json at all").unwrap_err();
        assert!(e.starts_with("Could not parse the plan as JSON"));
        assert!(parse_plan("").is_err());
    }

    #[test]
    fn bad_items_rejected_individually() {
        let t = TempDir::new();
        let p = preview(&t, &["a.txt"], r#"{"moves":[5, {"file":"a.txt"}, {"file":"a.txt","to":7}, null]}"#);
        assert_eq!(p.rejected.len(), 4);
        assert!(p.moves.is_empty());
    }

    #[test]
    fn traversal_rejected() {
        let t = TempDir::new();
        let p = preview(
            &t,
            &["a.txt", "b.txt", "c.txt"],
            r#"[{"file":"a.txt","to":"../x"},{"file":"b.txt","to":"Docs/../../x"},{"file":"c.txt","to":"Docs/./x"}]"#,
        );
        assert_eq!(p.rejected.len(), 3);
        assert!(p.moves.is_empty());
    }

    #[test]
    fn absolute_rejected() {
        let t = TempDir::new();
        let p = preview(
            &t,
            &["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"],
            r#"[{"file":"a.txt","to":"C:\\Windows"},{"file":"b.txt","to":"/etc"},{"file":"c.txt","to":"\\\\server\\share"},{"file":"d.txt","to":"C:"},{"file":"e.txt","to":"a::$DATA"}]"#,
        );
        assert_eq!(p.rejected.len(), 5, "{:?}", p.rejected);
    }

    #[test]
    fn root_variants_unchanged() {
        let t = TempDir::new();
        let p = preview(
            &t,
            &["a", "b", "c", "d", "e"],
            r#"[{"file":"a","to":""},{"file":"b","to":"."},{"file":"c","to":"/"},{"file":"d","to":"./"},{"file":"e","to":"Docs"}]"#,
        );
        assert_eq!(p.unchanged, vec!["a", "b", "c", "d"]);
        assert_eq!(p.moves.len(), 1);
    }

    #[test]
    fn normalization() {
        let t = TempDir::new();
        let p = preview(&t, &["a"], r#"[{"file":"a","to":"  ./Docs\\\\Work//2024/ "}]"#);
        assert_eq!(p.moves[0].to, "Docs/Work/2024");
    }

    #[test]
    fn reserved_and_invalid_rejected() {
        let t = TempDir::new();
        let p = preview(
            &t,
            &["a", "b", "c", "d", "e", "f"],
            r#"[{"file":"a","to":"con"},{"file":"b","to":"Docs/LPT1.txt"},{"file":"c","to":"what?"},{"file":"d","to":"trail."},{"file":"e","to":"x\u0001y"},{"file":"f","to":"CON .txt"}]"#,
        );
        assert_eq!(p.rejected.len(), 6, "{:?}", p.rejected);
        assert!(validate_name("COM1").is_err());
        assert!(validate_name("com9.log").is_err());
        assert!(validate_name("COM10").is_ok());
        assert!(validate_name("Console").is_ok());
        assert!(validate_name("ok name.txt").is_ok());
    }

    #[test]
    fn not_in_selection_and_separators() {
        let t = TempDir::new();
        let p = preview(
            &t,
            &["Report.PDF"],
            r#"[{"file":"secret.txt","to":"x"},{"file":"sub/Report.PDF","to":"x"},{"file":"report.pdf","to":"Docs"}]"#,
        );
        assert_eq!(p.rejected.len(), 2);
        assert_eq!(p.moves.len(), 1);
        assert_eq!(p.moves[0].file, "Report.PDF"); // real name reported
    }

    #[test]
    fn duplicates_first_wins() {
        let t = TempDir::new();
        let p = preview(
            &t,
            &["a.txt", "b.txt"],
            r#"[{"file":"a.txt","to":"X"},{"file":"A.TXT","to":"Y"},{"file":"b.txt","to":"../bad"},{"file":"b.txt","to":"Good"}]"#,
        );
        assert_eq!(p.moves.len(), 1);
        assert_eq!(p.moves[0].to, "X");
        assert_eq!(p.rejected.len(), 3);
        assert!(p.unassigned.is_empty()); // rejected entries still count as assigned
    }

    #[test]
    fn collisions() {
        let t = TempDir::new();
        t.file("a.txt");
        t.file("Docs/a.txt");
        t.file("other/a.txt");
        t.dir("v1.2");
        t.file("Docs/v1.2");
        let p = preview(
            &t,
            &["a.txt", "v1.2"],
            r#"[{"file":"a.txt","to":"Docs"},{"file":"v1.2","to":"Docs"}]"#,
        );
        assert_eq!(p.moves[0].final_name, "a (2).txt");
        assert_eq!(p.moves[1].final_name, "v1.2 (2)");

        // two plan items landing on the same name in the same folder
        let t2 = TempDir::new();
        t2.file("a.txt");
        t2.file("A (2).txt");
        t2.file("Docs/A.TXT");
        let p2 = preview(&t2, &["a.txt", "A (2).txt"], r#"[{"file":"a.txt","to":"docs"},{"file":"A (2).txt","to":"Docs"}]"#);
        assert_eq!(p2.moves[0].final_name, "a (2).txt");
        assert_eq!(p2.moves[1].final_name, "A (2) (2).txt");
        assert!(!p2.moves[0].new_folder);
    }

    #[test]
    fn numbered_name_rules() {
        assert_eq!(numbered_name(".gitignore", false, 2), ".gitignore (2)");
        assert_eq!(numbered_name("a.tar.gz", false, 3), "a.tar (3).gz");
    }

    #[test]
    fn folder_into_itself() {
        let t = TempDir::new();
        t.dir("Photos");
        t.file("img.jpg");
        let p = preview(
            &t,
            &["Photos", "img.jpg"],
            r#"[{"file":"Photos","to":"photos/2024"},{"file":"img.jpg","to":"Pics"}]"#,
        );
        assert_eq!(rejected_reason(&p, "Photos"), "Cannot move an item into itself");
        assert_eq!(p.moves.len(), 1);
    }

    #[test]
    fn into_other_mover_rejected_order_independent() {
        let t = TempDir::new();
        t.dir("Docs");
        t.file("x.txt");
        let p = preview(
            &t,
            &["Docs", "x.txt"],
            r#"[{"file":"x.txt","to":"Docs/sub"},{"file":"Docs","to":"Archive"}]"#,
        );
        assert!(rejected_reason(&p, "x.txt").contains("also being moved"));
        assert_eq!(p.moves.len(), 1);
    }

    #[test]
    fn destination_through_file_rejected() {
        let t = TempDir::new();
        t.file("notes.txt");
        t.file("a.txt");
        let p = preview(&t, &["a.txt"], r#"[{"file":"a.txt","to":"notes.txt/sub"}]"#);
        assert!(rejected_reason(&p, "a.txt").contains("already exists as a file"));
    }

    #[test]
    fn case_insensitive_existing_folder() {
        let t = TempDir::new();
        t.dir("Documents/Work");
        t.file("a.txt");
        t.file("b.txt");
        let p = preview(
            &t,
            &["a.txt", "b.txt"],
            r#"[{"file":"a.txt","to":"documents/WORK"},{"file":"b.txt","to":"DOCUMENTS/new/X"}]"#,
        );
        assert_eq!(p.moves[0].to, "Documents/Work");
        assert!(!p.moves[0].new_folder);
        assert_eq!(p.moves[1].to, "Documents/new/X");
        assert!(p.moves[1].new_folder);
    }

    #[test]
    fn new_folder_casing_merges() {
        let t = TempDir::new();
        let p = preview(&t, &["a", "b"], r#"[{"file":"a","to":"Music"},{"file":"b","to":"MUSIC"}]"#);
        assert_eq!(p.moves[0].to, "Music");
        assert_eq!(p.moves[1].to, "Music");
    }

    #[test]
    fn unchanged_and_unassigned() {
        let t = TempDir::new();
        let p = preview(&t, &["a", "b", "c"], r#"{"moves":[{"file":"a","to":""},{"file":"b","to":"X"}]}"#);
        assert_eq!(p.unchanged, vec!["a"]);
        assert_eq!(p.unassigned, vec!["c"]);
        assert_eq!(p.moves.len(), 1);
    }

    #[test]
    fn max_moves() {
        let t = TempDir::new();
        let n = MAX_MOVES + 5;
        let files: Vec<String> = (0..n).map(|i| format!("f{i}")).collect();
        let items = files.iter().map(|f| RawItem::Ok { file: f.clone(), to: "X".into(), reason: None, rename: None }).collect();
        let mut snap = DiskSnapshot::new(t.0.clone());
        let p = build_plan(&mut snap, &files, items);
        assert_eq!(p.moves.len(), MAX_MOVES);
        assert_eq!(p.rejected.len(), 5);
    }

    #[test]
    fn apply_and_undo_roundtrip() {
        let t = TempDir::new();
        let jd = TempDir::new();
        t.file("a.txt");
        t.file("b.txt");
        t.dir("Folder");
        t.file("Folder/inner.txt");
        t.file("Existing/a.txt");
        let moves = vec![
            ("a.txt".to_string(), "existing".to_string(), None),
            ("b.txt".to_string(), "New/Deep".to_string(), None),
            ("Folder".to_string(), "New".to_string(), None),
            ("evil".to_string(), "../x".to_string(), None),
        ];
        let r = apply_moves(&t.0, moves, &jd.0).unwrap();
        assert_eq!(r.done, 3, "{:?}", r.failed);
        assert_eq!(r.failed.len(), 1);
        assert!(t.0.join("Existing/a (2).txt").exists());
        assert!(t.0.join("New/Deep/b.txt").exists());
        assert!(t.0.join("New/Folder/inner.txt").exists());
        assert!(!t.0.join("a.txt").exists());

        let u = undo_last(&jd.0).unwrap();
        assert_eq!(u.done, 3, "{:?}", u.failed);
        assert!(u.failed.is_empty());
        assert!(t.0.join("a.txt").exists());
        assert!(t.0.join("b.txt").exists());
        assert!(t.0.join("Folder/inner.txt").exists());
        assert!(t.0.join("Existing/a.txt").exists());
        assert!(!t.0.join("New").exists()); // created folders removed
        assert!(t.0.join("Existing").exists()); // pre-existing kept

        // nothing left to undo
        let u2 = undo_last(&jd.0).unwrap();
        assert_eq!(u2.done, 0);
        assert!(u2.failed.is_empty());
    }

    #[test]
    fn undo_skips_occupied() {
        let t = TempDir::new();
        let jd = TempDir::new();
        t.file("a.txt");
        let r = apply_moves(&t.0, vec![("a.txt".into(), "X".into(), None)], &jd.0).unwrap();
        assert_eq!(r.done, 1);
        t.file("a.txt"); // occupy original
        let u = undo_last(&jd.0).unwrap();
        assert_eq!(u.done, 0);
        assert_eq!(u.failed.len(), 1);
        assert!(t.0.join("X/a.txt").exists()); // X not removed since non-empty
    }

    #[test]
    fn renames_validated_and_keep_extension() {
        let t = TempDir::new();
        t.file("IMG_2931.mp4");
        t.file("notes.txt");
        t.file("x.java");
        t.file("Beach Day.mp4");
        t.dir("Videos");
        let p = preview(
            &t,
            &["IMG_2931.mp4", "notes.txt", "x.java", "Beach Day.mp4"],
            r#"{"moves":[
                {"file":"IMG_2931.mp4","to":"Videos","rename":"Beach Day"},
                {"file":"notes.txt","to":"","rename":"School Notes.txt"},
                {"file":"x.java","to":"","rename":"../evil"},
                {"file":"Beach Day.mp4","to":"","rename":"beach day.mp4"}
            ]}"#,
        );
        let m = |f: &str| p.moves.iter().find(|m| m.file == f).unwrap();
        assert_eq!(m("IMG_2931.mp4").final_name, "Beach Day.mp4");
        assert_eq!(m("IMG_2931.mp4").rename.as_deref(), Some("Beach Day.mp4"));
        assert_eq!(m("notes.txt").to, "");
        assert_eq!(m("notes.txt").final_name, "School Notes.txt");
        // case-only rename in place is not treated as a collision with itself
        assert_eq!(m("Beach Day.mp4").final_name, "beach day.mp4");
        assert!(rejected_reason(&p, "x.java").contains("path separators"));
        assert!(p.unchanged.is_empty());
    }

    #[test]
    fn rename_apply_and_undo() {
        let t = TempDir::new();
        let jd = TempDir::new();
        t.file("IMG_1.jpg");
        t.file("Trip.jpg");
        let moves = vec![
            ("IMG_1.jpg".to_string(), "Photos".to_string(), Some("Trip".to_string())),
            ("Trip.jpg".to_string(), "".to_string(), Some("trip.jpg".to_string())),
        ];
        let r = apply_moves(&t.0, moves, &jd.0).unwrap();
        assert_eq!(r.done, 2, "{:?}", r.failed);
        assert!(t.0.join("Photos/Trip.jpg").exists());
        let names: Vec<String> = fs::read_dir(&t.0).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert!(names.contains(&"trip.jpg".to_string()), "{names:?}");
        let u = undo_last(&jd.0).unwrap();
        assert_eq!(u.done, 2, "{:?}", u.failed);
        assert!(t.0.join("IMG_1.jpg").exists());
        assert!(!t.0.join("Photos").exists());
        let names: Vec<String> = fs::read_dir(&t.0).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert!(names.contains(&"Trip.jpg".to_string()), "{names:?}");
    }
}
