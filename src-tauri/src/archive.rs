//! Compress to ZIP and Extract all.

use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};

use crate::fs_ops::{
    attrs, normalize, normalize_dir, normalize_item, path_str, unique_target, ATTR_DIRECTORY, ATTR_REPARSE,
};

/// Zips `paths` into `<dest>\<first name>.zip`. Links inside folders are skipped.
pub fn compress(paths: &[String], dest: &str) -> Result<String, String> {
    use zip::write::SimpleFileOptions;
    let dest = normalize_dir(dest)?;
    let items = paths.iter().map(|p| normalize_item(p)).collect::<Result<Vec<_>, _>>()?;
    let first = items.first().ok_or("Nothing selected")?;
    let stem = if first.is_dir() { first.file_name() } else { first.file_stem() };
    let stem = stem.map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "Archive".into());
    let target = unique_target(&dest, &format!("{stem}.zip"), false);
    let tmp = target.with_extension(format!("zip.{}.tmp", std::process::id()));

    let write = || -> Result<(), String> {
        let f = File::create_new(&tmp).map_err(|e| format!("Couldn't create the archive: {e}"))?;
        let mut z = zip::ZipWriter::new(io::BufWriter::new(f));
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let mut stack: Vec<(PathBuf, String)> = Vec::new();
        for i in &items {
            let name = i.file_name().ok_or("A drive can't be compressed")?.to_string_lossy().into_owned();
            stack.push((i.clone(), name));
        }
        while let Some((p, name)) = stack.pop() {
            let read_err = |e: io::Error| format!("Couldn't read '{}': {e}", p.display());
            let md = fs::symlink_metadata(&p).map_err(read_err)?;
            let a = attrs(&md);
            if a & ATTR_DIRECTORY == 0 {
                let opts = opts.large_file(md.len() >= u32::MAX as u64);
                z.start_file(name.as_str(), opts).map_err(|e| e.to_string())?;
                let mut src = File::open(&p).map_err(read_err)?;
                io::copy(&mut src, &mut z).map_err(read_err)?;
            } else if a & ATTR_REPARSE == 0 {
                z.add_directory(name.as_str(), opts).map_err(|e| e.to_string())?;
                for e in fs::read_dir(&p).map_err(read_err)? {
                    let e = e.map_err(read_err)?;
                    stack.push((e.path(), format!("{name}/{}", e.file_name().to_string_lossy())));
                }
            }
        }
        z.finish().map_err(|e| e.to_string())?;
        Ok(())
    };
    let r = write().and_then(|_| fs::rename(&tmp, &target).map_err(|e| e.to_string()));
    if r.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    r.map(|_| path_str(&target))
}

fn extract_zip(archive: &Path, out: &Path) -> Result<(), String> {
    let f = File::open(archive).map_err(|e| e.to_string())?;
    let mut z = zip::ZipArchive::new(io::BufReader::new(f)).map_err(|e| e.to_string())?;
    z.extract(out).map_err(|e| e.to_string())
}

/// bsdtar ships with Windows 10+ and reads zip, 7z, rar, tar.* (it refuses `..` and absolute paths).
fn extract_tar(archive: &Path, out: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let win = std::env::var_os("windir").map(PathBuf::from).unwrap_or_else(|| r"C:\Windows".into());
    let r = std::process::Command::new(win.join(r"System32\tar.exe"))
        .arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(out)
        .stdin(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Couldn't start tar.exe: {e}"))?;
    if r.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&r.stderr);
    Err(err.lines().next().unwrap_or("The archive can't be extracted").to_string())
}

/// Extracts into a new folder named after the archive, next to it. Returns that folder.
pub fn extract(path: &str) -> Result<String, String> {
    let archive = normalize(path)?;
    let parent = archive.parent().ok_or("No folder to extract into")?;
    let stem = archive.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let out = unique_target(parent, stem.strip_suffix(".tar").unwrap_or(&stem), true);
    fs::create_dir(&out).map_err(|e| format!("Couldn't create the folder: {e}"))?;
    let is_zip = archive.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip"));
    let mut r = if is_zip { extract_zip(&archive, &out) } else { extract_tar(&archive, &out) };
    if is_zip && r.is_err() {
        // A compression method the built-in reader doesn't know: let Windows' tar try.
        let _ = fs::remove_dir_all(&out);
        fs::create_dir(&out).map_err(|e| e.to_string())?;
        r = extract_tar(&archive, &out);
    }
    if let Err(e) = r {
        let _ = fs::remove_dir_all(&out);
        return Err(e);
    }
    Ok(path_str(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zip_roundtrip() {
        let d = std::env::temp_dir().join(format!("lumen_zip_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("a/ü sub")).unwrap();
        fs::write(d.join("a/ü sub/f.txt"), b"hello").unwrap();
        fs::write(d.join("b.txt"), b"b").unwrap();
        let z = compress(&[path_str(&d.join("a")), path_str(&d.join("b.txt"))], &path_str(&d)).unwrap();
        assert!(z.ends_with("a.zip"));
        let out = extract(&z).unwrap();
        assert!(out.ends_with("a (2)"), "{out}");
        assert_eq!(fs::read(Path::new(&out).join("a/ü sub/f.txt")).unwrap(), b"hello");
        assert!(Path::new(&out).join("b.txt").exists());
        fs::write(d.join("bad.zip"), b"nope").unwrap();
        assert!(extract(&path_str(&d.join("bad.zip"))).is_err());
        assert!(!d.join("bad").exists());
        let _ = fs::remove_dir_all(&d);
    }
}
