//! Recycle Bin contents, read from the `$I` index files next to each recycled `$R` item.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::fs_ops::{entry_from, path_str, unique_target};
use crate::model::Entry;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecycledItem {
    /// `path` is the `$R` item, `name` the original name.
    pub entry: Entry,
    pub original: String,
    /// ms since epoch
    pub deleted: i64,
}

/// `$I` file: version, size, FILETIME, then the original path (fixed 260 units in v1,
/// length-prefixed in v2).
fn parse_index(b: &[u8]) -> Option<(u64, i64, String)> {
    let u64_at = |i: usize| b.get(i..i + 8).and_then(|s| s.try_into().ok()).map(u64::from_le_bytes);
    let version = u64_at(0)?;
    let size = u64_at(8)?;
    let filetime = u64_at(16)?;
    let units = match version {
        1 => b.get(24..24 + 520)?,
        2 => {
            let n = u32::from_le_bytes(b.get(24..28)?.try_into().ok()?) as usize;
            b.get(28..28usize.checked_add(n.checked_mul(2)?)?)?
        }
        _ => return None,
    };
    let w: Vec<u16> = units.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|&c| c != 0).collect();
    let path = String::from_utf16_lossy(&w);
    let ms = (filetime / 10_000) as i64 - 11_644_473_600_000;
    (!path.is_empty()).then_some((size, ms, path))
}

/// The `$I` file of a `$R` item. None unless it sits directly inside `X:\$Recycle.Bin\<SID>`.
fn index_of(r: &Path) -> Option<PathBuf> {
    let rest = r.file_name()?.to_str()?.strip_prefix("$R")?;
    let bin = r.parent()?.parent()?;
    let is_bin = bin.file_name()?.to_str()?.eq_ignore_ascii_case("$Recycle.Bin") && bin.parent()?.parent().is_none();
    is_bin.then(|| r.with_file_name(format!("$I{rest}")))
}

pub fn list() -> Result<Vec<RecycledItem>, String> {
    let mut out = Vec::new();
    for letter in 'A'..='Z' {
        // Other users' folders can't be read and are skipped.
        let Ok(sids) = fs::read_dir(format!("{letter}:\\$Recycle.Bin")) else { continue };
        for sid in sids.flatten() {
            let Ok(items) = fs::read_dir(sid.path()) else { continue };
            for i in items.flatten() {
                let n = i.file_name().to_string_lossy().into_owned();
                let Some(rest) = n.strip_prefix("$I") else { continue };
                let r = sid.path().join(format!("$R{rest}"));
                let Ok(md) = fs::symlink_metadata(&r) else { continue };
                let Some((size, deleted, original)) = fs::read(i.path()).ok().and_then(|b| parse_index(&b)) else {
                    continue;
                };
                let name = Path::new(&original)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| original.clone());
                let mut entry = entry_from(&sid.path(), name, &md);
                entry.path = path_str(&r);
                entry.size = size;
                entry.hidden = false;
                out.push(RecycledItem { entry, original, deleted });
            }
        }
    }
    Ok(out)
}

/// Puts `$R` items back where they came from (numbered if the name is taken again).
/// Returns the restored paths.
pub fn restore(paths: Vec<String>) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for p in paths {
        let r = PathBuf::from(&p);
        let idx = index_of(&r).ok_or_else(|| format!("Not a Recycle Bin item: {p}"))?;
        let (_, _, original) =
            fs::read(&idx).ok().and_then(|b| parse_index(&b)).ok_or("The Recycle Bin entry can't be read")?;
        let is_dir = fs::symlink_metadata(&r).map_err(|e| format!("Couldn't restore: {e}"))?.is_dir();
        let orig = PathBuf::from(&original);
        let parent = orig.parent().ok_or("The original location is unknown")?;
        fs::create_dir_all(parent).map_err(|e| format!("Couldn't recreate '{}': {e}", parent.display()))?;
        let name = orig.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let target = unique_target(parent, &name, is_dir);
        fs::rename(&r, &target).map_err(|e| format!("Couldn't restore '{name}': {e}"))?;
        let _ = fs::remove_file(&idx);
        out.push(path_str(&target));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_v2_index() {
        let path = "C:\\x\\a b.txt";
        let mut b = Vec::new();
        b.extend_from_slice(&2u64.to_le_bytes());
        b.extend_from_slice(&7u64.to_le_bytes());
        b.extend_from_slice(&116_444_736_000_000_000u64.to_le_bytes()); // 1970-01-01
        let w: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        b.extend_from_slice(&(w.len() as u32).to_le_bytes());
        for u in &w {
            b.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(parse_index(&b).unwrap(), (7, 0, path.to_string()));
        assert!(parse_index(&b[..30]).is_none());
        assert!(parse_index(&[]).is_none());
    }

    #[test]
    fn only_real_bin_items() {
        assert!(index_of(Path::new(r"C:\$Recycle.Bin\S-1\$RABC.txt")).is_some());
        assert!(index_of(Path::new(r"C:\x\$Recycle.Bin\S-1\$RABC.txt")).is_none());
        assert!(index_of(Path::new(r"C:\$Recycle.Bin\S-1\file.txt")).is_none());
        assert!(index_of(Path::new(r"C:\Users\$RABC.txt")).is_none());
        assert!(restore(vec![r"C:\Windows\notepad.exe".into()]).is_err());
    }
}
