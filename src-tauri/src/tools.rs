//! v2 tools: folder size, properties, duplicate finder, disk usage, batch rename,
//! zip listing, terminal / VS Code launchers. Blocking; call from `spawn_blocking`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use xxhash_rust::xxh3::{xxh3_128, Xxh3};

use crate::fs_ops::{
    attrs, entry_from, is_noise, normalize, normalize_dir, normalize_item, path_str, ATTR_DIRECTORY, ATTR_HIDDEN,
    ATTR_REPARSE, ATTR_SYSTEM,
};
use crate::model::{
    DirSize, DuplicateGroup, DuplicateReport, OpFailure, OpResult, Properties, RenameRequest, UsageNode, ZipEntry,
    ZipListing,
};
use crate::plan::{push_journal, validate_name, Journal, JournalMove};

const ATTR_READONLY: u32 = 0x1;
const ATTR_OFFLINE: u32 = 0x1000;
const ATTR_RECALL_ON_OPEN: u32 = 0x40000;
const ATTR_RECALL_ON_DATA_ACCESS: u32 = 0x400000;
/// Cloud placeholders (OneDrive etc.): reading their content triggers a download.
pub(crate) const ATTR_CLOUD: u32 = ATTR_OFFLINE | ATTR_RECALL_ON_OPEN | ATTR_RECALL_ON_DATA_ACCESS;

fn is_dir_md(md: &fs::Metadata) -> bool {
    attrs(md) & ATTR_DIRECTORY != 0 || md.is_dir()
}

fn is_reparse(md: &fs::Metadata) -> bool {
    attrs(md) & ATTR_REPARSE != 0 || md.file_type().is_symlink()
}

fn to_millis(t: std::io::Result<SystemTime>) -> i64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn display_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path_str(p))
}

// ---------------------------------------------------------------------------
// dir_size
// ---------------------------------------------------------------------------

const DIR_SIZE_CAP: u64 = 2_000_000;

pub fn dir_size(path: &str) -> Result<DirSize, String> {
    let root = normalize(path)?;
    let md = fs::symlink_metadata(&root).map_err(|e| format!("Cannot open '{}': {e}", root.display()))?;
    let mut out = DirSize::default();
    if !md.is_dir() {
        out.bytes = md.len();
        out.files = 1;
        return Ok(out);
    }
    let mut stack = vec![root];
    let mut seen = 0u64;
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            out.partial = true;
            continue;
        };
        for e in rd {
            let Ok(e) = e else {
                out.partial = true;
                continue;
            };
            seen += 1;
            if seen > DIR_SIZE_CAP {
                out.partial = true;
                return Ok(out);
            }
            let Ok(md) = e.metadata() else {
                out.partial = true;
                continue;
            };
            if is_dir_md(&md) {
                out.dirs += 1;
                if !is_reparse(&md) {
                    stack.push(e.path());
                }
            } else {
                out.files += 1;
                out.bytes += md.len();
            }
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// properties
// ---------------------------------------------------------------------------

pub fn properties(path: &str) -> Result<Properties, String> {
    let p = normalize_item(path)?;
    let md = fs::symlink_metadata(&p).map_err(|e| format!("Cannot open '{}': {e}", p.display()))?;
    let a = attrs(&md);
    let is_dir = is_dir_md(&md);
    Ok(Properties {
        path: path_str(&p),
        name: display_name(&p),
        is_dir,
        size: if is_dir { 0 } else { md.len() },
        created: to_millis(md.created()),
        modified: to_millis(md.modified()),
        accessed: to_millis(md.accessed()),
        readonly: a & ATTR_READONLY != 0 || md.permissions().readonly(),
        hidden: a & ATTR_HIDDEN != 0,
        system: a & ATTR_SYSTEM != 0,
    })
}

// ---------------------------------------------------------------------------
// find_duplicates
// ---------------------------------------------------------------------------

const DUP_FILE_CAP: u64 = 500_000;
const PARTIAL_CHUNK: u64 = 64 * 1024;

fn partial_hash(path: &Path, size: u64) -> std::io::Result<u128> {
    let mut f = fs::File::open(path)?;
    let mut buf = vec![0u8; (PARTIAL_CHUNK * 2).min(size) as usize];
    if size <= PARTIAL_CHUNK * 2 {
        f.read_exact(&mut buf)?;
    } else {
        let (head, tail) = buf.split_at_mut(PARTIAL_CHUNK as usize);
        f.read_exact(head)?;
        f.seek(SeekFrom::Start(size - PARTIAL_CHUNK))?;
        f.read_exact(tail)?;
    }
    Ok(xxh3_128(&buf))
}

fn full_hash(path: &Path, buf: &mut [u8]) -> std::io::Result<u128> {
    let mut f = fs::File::open(path)?;
    let mut h = Xxh3::new();
    loop {
        let n = f.read(buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.digest128())
}

/// Groups `paths` by `key`, keeping only groups with 2+ members.
fn regroup<K: std::hash::Hash + Eq>(
    paths: Vec<Box<Path>>,
    mut key: impl FnMut(&Path) -> Option<K>,
) -> Vec<Vec<Box<Path>>> {
    let mut map: HashMap<K, Vec<Box<Path>>> = HashMap::new();
    for p in paths {
        if let Some(k) = key(&p) {
            map.entry(k).or_default().push(p);
        }
    }
    map.into_values().filter(|v| v.len() > 1).collect()
}

pub fn find_duplicates(root: &str, min_size: u64) -> Result<DuplicateReport, String> {
    let root = normalize_dir(root)?;
    let min_size = min_size.max(1);
    let mut by_size: HashMap<u64, Vec<Box<Path>>> = HashMap::new();
    let mut scanned = 0u64;
    let mut truncated = false;
    let mut stack: Vec<(PathBuf, String)> = vec![(root, String::new())];

    'walk: while let Some((dir, rel)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let Ok(md) = e.metadata() else { continue };
            let a = attrs(&md);
            if is_reparse(&md) {
                continue;
            }
            let lname = e.file_name().to_string_lossy().to_lowercase();
            if is_dir_md(&md) {
                let child_rel = if rel.is_empty() { lname.clone() } else { format!("{rel}/{lname}") };
                if !is_noise(&lname, &child_rel) {
                    stack.push((e.path(), child_rel));
                }
                continue;
            }
            scanned += 1;
            if scanned > DUP_FILE_CAP {
                scanned -= 1;
                truncated = true;
                break 'walk;
            }
            let size = md.len();
            if size < min_size || a & ATTR_CLOUD != 0 {
                continue;
            }
            by_size.entry(size).or_default().push(e.path().into_boxed_path());
        }
    }

    let mut groups = Vec::new();
    let mut buf = vec![0u8; 1024 * 1024];
    let mut sizes: Vec<(u64, Vec<Box<Path>>)> = by_size.into_iter().filter(|(_, v)| v.len() > 1).collect();
    sizes.sort_unstable_by_key(|(s, _)| std::cmp::Reverse(*s));
    for (size, paths) in sizes {
        for cand in regroup(paths, |p| partial_hash(p, size).ok()) {
            // Files up to 128 KB were hashed in full already.
            let full: Vec<(u128, Vec<Box<Path>>)> = if size <= PARTIAL_CHUNK * 2 {
                let h = partial_hash(&cand[0], size).unwrap_or_default();
                vec![(h, cand)]
            } else {
                let mut map: HashMap<u128, Vec<Box<Path>>> = HashMap::new();
                for p in cand {
                    if let Ok(h) = full_hash(&p, &mut buf) {
                        map.entry(h).or_default().push(p);
                    }
                }
                map.into_iter().filter(|(_, v)| v.len() > 1).collect()
            };
            for (hash, paths) in full {
                let mut entries: Vec<_> = paths
                    .iter()
                    .filter_map(|p| {
                        let md = fs::symlink_metadata(p).ok()?;
                        let parent = p.parent()?;
                        Some(entry_from(parent, display_name(p), &md))
                    })
                    .collect();
                if entries.len() < 2 {
                    continue;
                }
                entries.sort_by_cached_key(|e| e.path.to_lowercase());
                groups.push(DuplicateGroup { size, hash: format!("{hash:032x}"), entries });
            }
        }
    }
    let wasted_of = |g: &DuplicateGroup| g.size * (g.entries.len() as u64 - 1);
    groups.sort_by_key(|g| std::cmp::Reverse(wasted_of(g)));
    let wasted = groups.iter().map(wasted_of).sum();
    Ok(DuplicateReport { groups, scanned, wasted, truncated })
}

// ---------------------------------------------------------------------------
// disk_usage
// ---------------------------------------------------------------------------

const USAGE_ENTRY_CAP: u64 = 5_000_000;

struct UsageWalk {
    max_depth: u32,
    max_children: usize,
    seen: u64,
}

impl UsageWalk {
    fn over_cap(&mut self) -> bool {
        self.seen += 1;
        self.seen > USAGE_ENTRY_CAP
    }

    /// Total bytes below `dir` without building nodes (iterative).
    fn total(&mut self, dir: &Path) -> u64 {
        let mut sum = 0;
        let mut stack = vec![dir.to_path_buf()];
        while let Some(d) = stack.pop() {
            let Ok(rd) = fs::read_dir(&d) else { continue };
            for e in rd.flatten() {
                if self.over_cap() {
                    return sum;
                }
                let Ok(md) = e.metadata() else { continue };
                if is_dir_md(&md) {
                    if !is_reparse(&md) {
                        stack.push(e.path());
                    }
                } else {
                    sum += md.len();
                }
            }
        }
        sum
    }

    /// Node for directory `dir` at `depth` (root = 0). Children only while depth < max_depth.
    fn node(&mut self, dir: &Path, depth: u32) -> UsageNode {
        let mut node =
            UsageNode { name: display_name(dir), path: path_str(dir), size: 0, is_dir: true, children: Vec::new() };
        if depth >= self.max_depth {
            node.size = self.total(dir);
            return node;
        }
        let Ok(rd) = fs::read_dir(dir) else { return node };
        let mut kids = Vec::new();
        for e in rd.flatten() {
            if self.over_cap() {
                break;
            }
            let Ok(md) = e.metadata() else { continue };
            let child = if is_dir_md(&md) {
                if is_reparse(&md) {
                    UsageNode {
                        name: e.file_name().to_string_lossy().into_owned(),
                        path: path_str(&e.path()),
                        size: 0,
                        is_dir: true,
                        children: Vec::new(),
                    }
                } else {
                    self.node(&e.path(), depth + 1)
                }
            } else {
                UsageNode {
                    name: e.file_name().to_string_lossy().into_owned(),
                    path: path_str(&e.path()),
                    size: md.len(),
                    is_dir: false,
                    children: Vec::new(),
                }
            };
            node.size += child.size;
            kids.push(child);
        }
        kids.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        if kids.len() > self.max_children {
            let rest = kids.split_off(self.max_children);
            let n = rest.len();
            kids.push(UsageNode {
                name: format!("({n} smaller item{})", if n == 1 { "" } else { "s" }),
                path: String::new(),
                size: rest.iter().map(|k| k.size).sum(),
                is_dir: false,
                children: Vec::new(),
            });
        }
        node.children = kids;
        node
    }
}

pub fn disk_usage(root: &str, max_depth: u32, max_children: u32) -> Result<UsageNode, String> {
    let root = normalize_dir(root)?;
    let max_depth = if max_depth == 0 { 3 } else { max_depth.min(12) };
    let max_children = if max_children == 0 { 40 } else { (max_children as usize).min(1000) };
    Ok(UsageWalk { max_depth, max_children, seen: 0 }.node(&root, 0))
}

// ---------------------------------------------------------------------------
// batch_rename
// ---------------------------------------------------------------------------

struct RenameJob {
    item: String,
    src: PathBuf,
    dst: PathBuf,
    tmp: Option<PathBuf>,
}

fn lower(p: &Path) -> String {
    p.to_string_lossy().to_lowercase()
}

fn temp_name(parent: &Path, i: usize, taken: &HashSet<String>) -> PathBuf {
    let pid = std::process::id();
    let mut n = 0u32;
    loop {
        let p = parent.join(format!(".lumen-rename-{pid}-{i}-{n}.tmp"));
        if fs::symlink_metadata(&p).is_err() && !taken.contains(&lower(&p)) {
            return p;
        }
        n += 1;
    }
}

/// Renames items in place. Swaps and chains (a→b, b→a) work via two phases through
/// temporary names; the journal records those hops so `plan::undo_last` reverts cleanly.
pub fn batch_rename(items: Vec<RenameRequest>, journal_dir: &Path) -> Result<OpResult, String> {
    let mut failed = Vec::new();
    let mut done = 0u32;
    let mut jobs: Vec<RenameJob> = Vec::new();
    let mut src_keys: HashSet<String> = HashSet::new();

    // 1. Per-item validation.
    for it in items {
        let new_name = it.new_name.trim().to_string();
        let src = match normalize_item(&it.path) {
            Ok(s) => s,
            Err(e) => {
                failed.push(OpFailure { item: it.path, error: e });
                continue;
            }
        };
        let Some(parent) = src.parent().map(Path::to_path_buf) else {
            failed.push(OpFailure { item: it.path, error: "Cannot rename a drive root".into() });
            continue;
        };
        if let Err(e) = validate_name(&new_name) {
            failed.push(OpFailure { item: it.path, error: e });
            continue;
        }
        if !src_keys.insert(lower(&src)) {
            failed.push(OpFailure { item: it.path, error: "Listed more than once".into() });
            continue;
        }
        if src.file_name().is_some_and(|n| n.to_string_lossy() == new_name) {
            done += 1; // nothing to do
            src_keys.remove(&lower(&src));
            continue;
        }
        jobs.push(RenameJob { item: it.path, dst: parent.join(&new_name), src, tmp: None });
    }

    // 2. Collisions: with each other, and with existing items not being renamed away.
    let mut targets: HashSet<String> = HashSet::new();
    jobs.retain(|j| {
        let key = lower(&j.dst);
        if !targets.insert(key.clone()) {
            failed.push(OpFailure { item: j.item.clone(), error: "Another item in this batch gets the same name".into() });
            return false;
        }
        if key != lower(&j.src) && !src_keys.contains(&key) && fs::symlink_metadata(&j.dst).is_ok() {
            let name = j.dst.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            failed.push(OpFailure { item: j.item.clone(), error: format!("An item named '{name}' already exists") });
            return false;
        }
        true
    });

    // 3. Execute per parent folder, deepest first (so children are renamed before their ancestors).
    let mut by_parent: HashMap<String, Vec<RenameJob>> = HashMap::new();
    for j in jobs {
        by_parent.entry(lower(j.src.parent().unwrap_or(Path::new("")))).or_default().push(j);
    }
    let mut groups: Vec<Vec<RenameJob>> = by_parent.into_values().collect();
    groups.sort_by_key(|g| std::cmp::Reverse(g[0].src.components().count()));

    let mut journal = Journal::default();
    let mut taken: HashSet<String> = HashSet::new();
    for mut group in groups {
        let mut hops: Vec<JournalMove> = Vec::new();
        // Phase 1: everything to a temporary name.
        for (i, j) in group.iter_mut().enumerate() {
            let parent = j.src.parent().unwrap_or(Path::new("")).to_path_buf();
            let tmp = temp_name(&parent, i, &taken);
            match fs::rename(&j.src, &tmp) {
                Ok(()) => {
                    taken.insert(lower(&tmp));
                    hops.push(JournalMove { from_abs: path_str(&j.src), to_abs: path_str(&tmp), hop: true });
                    j.tmp = Some(tmp);
                }
                Err(e) => failed.push(OpFailure { item: j.item.clone(), error: format!("Could not rename: {e}") }),
            }
        }
        // Phase 2: temporary name to final name (never overwriting).
        let mut finals: Vec<JournalMove> = Vec::new();
        for j in &group {
            let Some(tmp) = &j.tmp else { continue };
            let res = if fs::symlink_metadata(&j.dst).is_ok() {
                let name = j.dst.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                Err(format!("An item named '{name}' already exists"))
            } else {
                fs::rename(tmp, &j.dst).map_err(|e| format!("Could not rename: {e}"))
            };
            match res {
                Ok(()) => {
                    done += 1;
                    finals.push(JournalMove { from_abs: path_str(tmp), to_abs: path_str(&j.dst), hop: false });
                }
                Err(error) => {
                    // Put it back; if even that fails, keep the hop journaled so undo can restore it.
                    let back = fs::symlink_metadata(&j.src).is_err() && fs::rename(tmp, &j.src).is_ok();
                    let error = if back {
                        let tmp_s = path_str(tmp);
                        hops.retain(|h| h.to_abs != tmp_s);
                        error
                    } else {
                        format!("{error} (item left as '{}')", path_str(tmp))
                    };
                    failed.push(OpFailure { item: j.item.clone(), error });
                }
            }
        }
        journal.moves.extend(hops);
        journal.moves.extend(finals);
    }

    if !journal.moves.is_empty() {
        if let Err(e) = push_journal(journal_dir, &journal) {
            failed.push(OpFailure { item: String::new(), error: format!("Undo journal could not be saved: {e}") });
        }
    }
    Ok(OpResult { done, failed })
}

// ---------------------------------------------------------------------------
// list_zip
// ---------------------------------------------------------------------------

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn zip_time_ms(dt: Option<zip::DateTime>) -> i64 {
    let Some(dt) = dt else { return 0 };
    let (y, mo, d) = (dt.year() as i64, dt.month() as i64, dt.day() as i64);
    if !(1980..=2107).contains(&y) || !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return 0;
    }
    let (h, mi, s) = (dt.hour() as i64, dt.minute() as i64, dt.second() as i64);
    if h > 23 || mi > 59 || s > 60 {
        return 0;
    }
    // DOS times carry no zone; treated as UTC (best effort).
    (days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + s) * 1000
}

pub fn list_zip(path: &str, max_entries: u32) -> Result<ZipListing, String> {
    let p = normalize(path)?;
    let f = fs::File::open(&p).map_err(|e| format!("Cannot open file: {e}"))?;
    let mut ar = zip::ZipArchive::new(std::io::BufReader::new(f)).map_err(|e| format!("Not a readable zip archive: {e}"))?;
    let max = if max_entries == 0 { 20_000 } else { (max_entries as usize).min(200_000) };
    let mut entries = Vec::with_capacity(ar.len().min(max));
    let mut total_size = 0u64;
    for i in 0..ar.len() {
        let Ok(zf) = ar.by_index_raw(i) else { continue };
        total_size = total_size.saturating_add(zf.size());
        if entries.len() < max {
            let name = match zf.name() {
                Ok(n) => n.into_owned(),
                Err(_) => String::from_utf8_lossy(zf.name_raw()).into_owned(),
            }
            .replace('\\', "/");
            entries.push(ZipEntry {
                is_dir: zf.is_dir() || name.ends_with('/'),
                name,
                size: zf.size(),
                compressed_size: zf.compressed_size(),
                modified: zip_time_ms(zf.last_modified()),
            });
        }
    }
    Ok(ZipListing { truncated: ar.len() > max, entries, total_size })
}

// ---------------------------------------------------------------------------
// terminal / VS Code
// ---------------------------------------------------------------------------

fn working_dir(path: &str) -> Result<PathBuf, String> {
    let p = normalize(path)?;
    if p.is_dir() {
        Ok(p)
    } else {
        p.parent().map(Path::to_path_buf).ok_or_else(|| format!("Not a folder: {}", p.display()))
    }
}

#[cfg(windows)]
fn find_on_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(exe)).find(|p| fs::symlink_metadata(p).is_ok())
}

/// PowerShell single-quoted literal (also doubles the typographic quotes PowerShell treats as `'`).
fn ps_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
            out.push(c);
        }
        out.push(c);
    }
    out.push('\'');
    out
}

#[cfg(windows)]
pub fn open_terminal(path: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NEW_CONSOLE: u32 = 0x10;
    let dir = working_dir(path)?;
    // wt treats ';' as a command separator, so such paths go to PowerShell.
    if !path_str(&dir).contains(';') {
        if let Some(wt) = find_on_path("wt.exe") {
            if Command::new(wt).arg("-d").arg(&dir).current_dir(&dir).spawn().is_ok() {
                return Ok(());
            }
        }
    }
    let cmd = format!("Set-Location -LiteralPath {}", ps_quote(&path_str(&dir)));
    Command::new("powershell.exe")
        .args(["-NoLogo", "-NoExit", "-Command", &cmd])
        .current_dir(&dir)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open a terminal: {e}"))
}

#[cfg(windows)]
pub fn open_in_vscode(path: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::time::{Duration, Instant};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const NOT_FOUND: &str = "VS Code's 'code' command was not found";
    let p = normalize(path)?;
    let mut s = path_str(&p);
    if s.ends_with('\\') {
        s.push('.'); // `"C:\"` would escape the closing quote further down the chain
    }
    // Windows paths cannot contain '"', so quoting is sufficient for cmd.
    let mut child = Command::new("cmd.exe")
        .arg("/D")
        .arg("/C")
        .raw_arg(format!("code \"{s}\""))
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| NOT_FOUND.to_string())?;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        match child.try_wait() {
            Ok(Some(st)) if st.success() => return Ok(()),
            Ok(Some(_)) => return Err(NOT_FOUND.into()),
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => return Ok(()),
        }
    }
    Ok(()) // still running: VS Code launched and kept the CLI attached
}

#[cfg(not(windows))]
pub fn open_terminal(path: &str) -> Result<(), String> {
    let _ = working_dir(path)?;
    Err("Opening a terminal is only supported on Windows".into())
}

#[cfg(not(windows))]
pub fn open_in_vscode(_path: &str) -> Result<(), String> {
    Err("VS Code's 'code' command was not found".into())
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
            let p = std::env::temp_dir()
                .join(format!("lumen_tools_{}_{}", std::process::id(), COUNTER.fetch_add(1, Ordering::SeqCst)));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            TempDir(dunce::canonicalize(&p).unwrap())
        }
        fn write(&self, rel: &str, data: &[u8]) {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, data).unwrap();
        }
        fn s(&self, rel: &str) -> String {
            path_str(&self.0.join(rel))
        }
        fn names(&self) -> Vec<String> {
            let mut v: Vec<String> =
                fs::read_dir(&self.0).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            v.sort();
            v
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn dir_size_counts() {
        let t = TempDir::new();
        t.write("a.bin", &[0; 10]);
        t.write("sub/b.bin", &[0; 20]);
        t.write("sub/deeper/c.bin", &[0; 30]);
        let d = dir_size(&t.s("")).unwrap();
        assert_eq!((d.bytes, d.files, d.dirs, d.partial), (60, 3, 2, false));
        let f = dir_size(&t.s("a.bin")).unwrap();
        assert_eq!((f.bytes, f.files), (10, 1));
    }

    #[test]
    fn properties_basic() {
        let t = TempDir::new();
        t.write("f.txt", b"hello");
        let p = properties(&t.s("f.txt")).unwrap();
        assert_eq!(p.name, "f.txt");
        assert!(!p.is_dir);
        assert_eq!(p.size, 5);
        assert!(p.modified > 0 && p.created > 0);
        assert!(!p.readonly);
        let mut perm = fs::metadata(t.0.join("f.txt")).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(t.0.join("f.txt"), perm.clone()).unwrap();
        assert!(properties(&t.s("f.txt")).unwrap().readonly);
        #[allow(clippy::permissions_set_readonly_false)]
        perm.set_readonly(false);
        fs::set_permissions(t.0.join("f.txt"), perm).unwrap();
        let d = properties(&t.s("")).unwrap();
        assert!(d.is_dir);
        assert_eq!(d.size, 0);
    }

    #[test]
    fn duplicates_found() {
        let t = TempDir::new();
        let big: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        let mut big2 = big.clone();
        big2[150_000] ^= 1; // same size, same head/tail, different middle
        t.write("a.bin", &big);
        t.write("sub/b.bin", &big);
        t.write("sub/c.bin", &big);
        t.write("d.bin", &big2);
        t.write("s1.txt", &[7u8; 2000]);
        t.write("s2.txt", &[7u8; 2000]);
        t.write("s3.txt", &[8u8; 2000]); // same size, different content
        t.write("tiny1", b"x");
        t.write("tiny2", b"x");
        t.write("e1", b"");
        t.write("e2", b"");
        t.write("node_modules/x.bin", &big);
        let r = find_duplicates(&t.s(""), 1024).unwrap();
        assert!(!r.truncated);
        assert_eq!(r.groups.len(), 2, "{:?}", r.groups);
        assert_eq!(r.groups[0].size, 300_000);
        assert_eq!(r.groups[0].entries.len(), 3);
        assert_eq!(r.groups[0].hash.len(), 32);
        assert!(r.groups[0].entries.iter().all(|e| !e.name.starts_with('d')));
        assert_eq!(r.groups[1].entries.len(), 2);
        assert_eq!(r.wasted, 600_000 + 2000);
        // min_size 0 still ignores empty files but finds tiny ones
        let r = find_duplicates(&t.s(""), 0).unwrap();
        assert_eq!(r.groups.len(), 3);
    }

    #[test]
    fn disk_usage_aggregates_and_merges() {
        let t = TempDir::new();
        t.write("deep/l2/l3/l4/huge.bin", &[0; 5000]);
        t.write("deep/l2/f.bin", &[0; 100]);
        for i in 0..5 {
            t.write(&format!("small{i}.bin"), &[0; 10]);
        }
        t.write("mid.bin", &[0; 1000]);
        let u = disk_usage(&t.s(""), 2, 3).unwrap();
        assert_eq!(u.size, 5000 + 100 + 50 + 1000);
        assert_eq!(u.children.len(), 4);
        assert_eq!(u.children[0].name, "deep");
        assert_eq!(u.children[0].size, 5100);
        assert_eq!(u.children[1].name, "mid.bin");
        assert_eq!(u.children[3].name, "(4 smaller items)");
        assert_eq!(u.children[3].path, "");
        assert_eq!(u.children[3].size, 40);
        // depth 1 has children, depth 2 (max) aggregated without children
        let l2 = &u.children[0].children[0];
        assert_eq!(l2.name, "l2");
        assert_eq!(l2.size, 5100);
        assert!(l2.children.is_empty());
    }

    fn rq(path: String, new_name: &str) -> RenameRequest {
        RenameRequest { path, new_name: new_name.into() }
    }

    #[test]
    fn batch_rename_swap_case_and_undo() {
        let t = TempDir::new();
        let jd = TempDir::new();
        t.write("a.txt", b"A");
        t.write("b.txt", b"B");
        t.write("c.txt", b"C");
        t.write("x.txt", b"X");
        t.write("Folder/inner.txt", b"I");
        t.write("keep.txt", b"K");
        let r = batch_rename(
            vec![
                rq(t.s("a.txt"), "b.txt"),
                rq(t.s("b.txt"), "a.txt"),
                rq(t.s("c.txt"), "C.TXT"),
                rq(t.s("x.txt"), "keep.txt"),       // collides with existing
                rq(t.s("Folder/inner.txt"), "in2.txt"),
                rq(t.s("Folder"), "Renamed"),       // parent and child in one batch
                rq(t.s("missing.txt"), "z.txt"),    // does not exist
                rq(t.s("keep.txt"), "bad/name"),    // invalid name
            ],
            &jd.0,
        )
        .unwrap();
        assert_eq!(r.done, 5, "{:?}", r.failed);
        assert_eq!(r.failed.len(), 3, "{:?}", r.failed);
        assert_eq!(fs::read(t.0.join("b.txt")).unwrap(), b"A");
        assert_eq!(fs::read(t.0.join("a.txt")).unwrap(), b"B");
        assert_eq!(fs::read(t.0.join("Renamed/in2.txt")).unwrap(), b"I");
        assert_eq!(t.names(), ["C.TXT", "Renamed", "a.txt", "b.txt", "keep.txt", "x.txt"]);

        let u = crate::plan::undo_last(&jd.0).unwrap();
        assert!(u.failed.is_empty(), "{:?}", u.failed);
        assert_eq!(u.done, 5);
        assert_eq!(fs::read(t.0.join("a.txt")).unwrap(), b"A");
        assert_eq!(fs::read(t.0.join("b.txt")).unwrap(), b"B");
        assert_eq!(fs::read(t.0.join("Folder/inner.txt")).unwrap(), b"I");
        assert_eq!(t.names(), ["Folder", "a.txt", "b.txt", "c.txt", "keep.txt", "x.txt"]);
    }

    #[test]
    fn batch_rename_chain_and_dupe_targets() {
        let t = TempDir::new();
        let jd = TempDir::new();
        t.write("1", b"1");
        t.write("2", b"2");
        t.write("p", b"p");
        t.write("q", b"q");
        // chain 1->2, 2->3 ; p and q both -> r (second fails)
        let r = batch_rename(
            vec![rq(t.s("1"), "2"), rq(t.s("2"), "3"), rq(t.s("p"), "r"), rq(t.s("q"), "R")],
            &jd.0,
        )
        .unwrap();
        assert_eq!(r.done, 3, "{:?}", r.failed);
        assert_eq!(r.failed.len(), 1);
        assert_eq!(fs::read(t.0.join("2")).unwrap(), b"1");
        assert_eq!(fs::read(t.0.join("3")).unwrap(), b"2");
        assert_eq!(t.names(), ["2", "3", "q", "r"]);
        let u = crate::plan::undo_last(&jd.0).unwrap();
        assert_eq!(u.done, 3, "{:?}", u.failed);
        assert_eq!(t.names(), ["1", "2", "p", "q"]);
        assert_eq!(fs::read(t.0.join("1")).unwrap(), b"1");
    }

    #[test]
    fn zip_listing() {
        use std::io::Write;
        let t = TempDir::new();
        let zp = t.0.join("t.zip");
        {
            let f = fs::File::create(&zp).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored)
                .last_modified_time(zip::DateTime::from_date_and_time(2020, 1, 2, 3, 4, 6).unwrap());
            w.add_directory("dir/", opts).unwrap();
            w.start_file("dir/a.txt", opts).unwrap();
            w.write_all(b"hello").unwrap();
            w.start_file("b.txt", opts).unwrap();
            w.write_all(b"worlds!").unwrap();
            w.finish().unwrap();
        }
        let l = list_zip(&path_str(&zp), 0).unwrap();
        assert!(!l.truncated);
        assert_eq!(l.entries.len(), 3);
        assert_eq!(l.total_size, 12);
        assert!(l.entries[0].is_dir && l.entries[0].name == "dir/");
        assert_eq!(l.entries[1].name, "dir/a.txt");
        assert_eq!(l.entries[1].size, 5);
        // 2020-01-02T03:04:06Z
        assert_eq!(l.entries[1].modified, 1_577_934_246_000);
        let l = list_zip(&path_str(&zp), 2).unwrap();
        assert!(l.truncated);
        assert_eq!(l.entries.len(), 2);
        assert_eq!(l.total_size, 12);
        t.write("bad.zip", b"not a zip");
        assert!(list_zip(&t.s("bad.zip"), 0).is_err());
    }

    #[test]
    fn ps_quoting() {
        assert_eq!(ps_quote(r"C:\it's"), r"'C:\it''s'");
        assert_eq!(ps_quote("a\u{2019}b"), "'a\u{2019}\u{2019}b'");
    }
}
