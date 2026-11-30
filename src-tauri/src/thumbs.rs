//! `thumb://` protocol: Windows shell thumbnails as PNG, disk-cached.
//!
//! URL: `http://thumb.localhost/<percent-encoded absolute path>?s=<px>` (what
//! `convertFileSrc(path, "thumb")` produces on Windows). Unknown query params are ignored.
//! 200 = PNG; 404 = no real thumbnail (the frontend shows its own icon); 503 = busy.

use std::borrow::Cow;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use crossbeam_channel::{bounded, Receiver, Sender, TrySendError};
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};
use xxhash_rust::xxh3::Xxh3;

const WORKERS: usize = 2;
const QUEUE: usize = 512;
const CACHE_CAP_BYTES: u64 = 300 * 1024 * 1024;

struct Job {
    path: PathBuf,
    size: u32,
    /// Shell icon instead of a thumbnail.
    icon: bool,
    responder: UriSchemeResponder,
}

struct Pool {
    tx: Sender<Job>,
    /// Icons have their own workers so slow thumbnails never hold them up.
    icons: Sender<Job>,
}

static POOL: OnceLock<Option<Pool>> = OnceLock::new();

fn respond(responder: UriSchemeResponder, status: StatusCode, body: Vec<u8>) {
    let mut b = Response::builder().status(status).header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
    b = if status == StatusCode::OK {
        b.header(header::CONTENT_TYPE, "image/png").header(header::CACHE_CONTROL, "max-age=31536000")
    } else {
        b.header(header::CACHE_CONTROL, "no-store")
    };
    let res = b.body(Cow::Owned(body)).unwrap_or_else(|_| Response::new(Cow::Borrowed(&[][..])));
    responder.respond(res);
}

/// Parses `/<percent-encoded path>` and `s=` from the request URI.
pub(crate) fn parse_request(uri: &str) -> Option<(PathBuf, u32)> {
    let rest = uri.split_once("://").map(|(_, r)| r).unwrap_or(uri);
    // drop authority (thumb.localhost / localhost)
    let rest = if uri.contains("://") { rest.find('/').map(|i| &rest[i..]).unwrap_or("/") } else { rest };
    let (raw_path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let decoded = percent_encoding::percent_decode_str(raw_path.trim_start_matches('/')).decode_utf8().ok()?;
    if decoded.is_empty() {
        return None;
    }
    let mut size = 256u32;
    for kv in query.split('&') {
        if let Some(v) = kv.strip_prefix("s=") {
            if let Ok(n) = v.parse::<u32>() {
                size = n;
            }
        }
    }
    Some((PathBuf::from(decoded.replace('/', "\\")), size.clamp(32, 512)))
}

/// `i=1`: the path is a shell name ("C:\\x", "::{guid}", "dir:" = a plain folder, "ext:txt", "ext:" = no extension) and the
/// reply is its icon at exactly `s` px.
fn parse_icon(uri: &str) -> Option<(PathBuf, u32)> {
    let (_, query) = uri.split_once('?')?;
    if !query.split('&').any(|kv| kv == "i=1") {
        return None;
    }
    let size = query.split('&').find_map(|kv| kv.strip_prefix("s=")).and_then(|v| v.parse().ok()).unwrap_or(16u32);
    Some((parse_request(uri)?.0, size.clamp(16, 256)))
}

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let uri = request.uri().to_string();
    let icon = parse_icon(&uri);
    let is_icon = icon.is_some();
    let Some((path, size)) = icon.or_else(|| parse_request(&uri)) else {
        return respond(responder, StatusCode::NOT_FOUND, Vec::new());
    };
    let pool = POOL.get_or_init(|| {
        let dir = ctx.app_handle().path().app_cache_dir().ok()?.join("thumbs");
        Some(start_pool(dir))
    });
    let Some(pool) = pool else {
        return respond(responder, StatusCode::SERVICE_UNAVAILABLE, Vec::new());
    };
    let tx = if is_icon { &pool.icons } else { &pool.tx };
    match tx.try_send(Job { path, size, icon: is_icon, responder }) {
        Ok(()) => {}
        Err(TrySendError::Full(j)) | Err(TrySendError::Disconnected(j)) => {
            respond(j.responder, StatusCode::SERVICE_UNAVAILABLE, Vec::new())
        }
    }
}

fn start_pool(cache_dir: PathBuf) -> Pool {
    let _ = fs::create_dir_all(&cache_dir);
    let (tx, rx) = bounded::<Job>(QUEUE);
    let (icons, irx) = bounded::<Job>(QUEUE);
    {
        let dir = cache_dir.clone();
        let _ = std::thread::Builder::new().name("thumb-prune".into()).spawn(move || prune_cache(&dir, CACHE_CAP_BYTES));
    }
    for i in 0..WORKERS * 2 {
        let rx = if i < WORKERS { rx.clone() } else { irx.clone() };
        let dir = cache_dir.clone();
        let _ = std::thread::Builder::new().name(format!("thumb-{i}")).spawn(move || worker(rx, dir));
    }
    Pool { tx, icons }
}

fn worker(rx: Receiver<Job>, cache_dir: PathBuf) {
    let _com = com::init();
    while let Ok(job) = rx.recv() {
        let png = if job.icon { icon_png(&job.path, job.size) } else { serve(&job.path, job.size, &cache_dir) };
        let (status, body) = match png {
            Some(png) => (StatusCode::OK, png),
            None => (StatusCode::NOT_FOUND, Vec::new()),
        };
        respond(job.responder, status, body);
    }
}

fn cache_key(path: &Path, md: &fs::Metadata, size: u32) -> String {
    let mtime = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
    let mut h = Xxh3::new();
    h.update(path.to_string_lossy().to_lowercase().as_bytes());
    h.update(&md.len().to_le_bytes());
    h.update(&mtime.to_le_bytes());
    h.update(&size.to_le_bytes());
    format!("{:016x}", h.digest())
}

/// Cached PNG, or a fresh one. A 0-byte cache file marks "no thumbnail".
fn serve(path: &Path, size: u32, cache_dir: &Path) -> Option<Vec<u8>> {
    let md = fs::metadata(path).ok()?;
    let cached = cache_dir.join(format!("{}.png", cache_key(path, &md, size)));
    if let Ok(bytes) = fs::read(&cached) {
        return (!bytes.is_empty()).then_some(bytes);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Cloud placeholders: asking for a thumbnail could download the file.
        let cloud = md.file_attributes() & crate::tools::ATTR_CLOUD != 0;
        let png = generate_png(path, size, cloud);
        let tmp = cached.with_extension(format!("{}.tmp", std::process::id()));
        // No negative marker for placeholders: hydrating one changes neither size nor mtime.
        if png.is_some() || !cloud {
            let data: &[u8] = png.as_deref().unwrap_or(&[]);
            if fs::write(&tmp, data).is_ok() && fs::rename(&tmp, &cached).is_err() {
                let _ = fs::remove_file(&tmp);
            }
        }
        png
    }
    #[cfg(not(windows))]
    {
        let _ = cached;
        None
    }
}

/// Deletes the oldest cache files until the folder is under `cap` bytes.
fn prune_cache(dir: &Path, cap: u64) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let md = e.metadata().ok()?;
            md.is_file().then(|| (md.modified().unwrap_or(UNIX_EPOCH), md.len(), e.path()))
        })
        .collect();
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    if total <= cap {
        return;
    }
    files.sort_by_key(|f| f.0);
    for (_, len, p) in files {
        if total <= cap * 8 / 10 {
            break;
        }
        if fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

// ---------------------------------------------------------------------------
// Windows shell thumbnail extraction
// ---------------------------------------------------------------------------

#[cfg(windows)]
pub(crate) mod com {
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};

    pub struct ComGuard(bool);
    /// Initializes COM (STA) for this thread until the guard drops.
    pub fn init() -> ComGuard {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        ComGuard(hr.is_ok())
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }
}

#[cfg(not(windows))]
pub(crate) mod com {
    pub fn init() {}
}

/// BGRA pixels (straight alpha), top-down.
#[cfg(windows)]
struct Bgra {
    w: u32,
    h: u32,
    px: Vec<u8>,
}

#[cfg(windows)]
pub(crate) fn generate_png(path: &Path, size: u32, cache_only: bool) -> Option<Vec<u8>> {
    let img = shell_thumbnail(path, size, cache_only)?;
    let img = downscale(img, size);
    encode_png(&img)
}

#[cfg(windows)]
fn shell_thumbnail(path: &Path, size: u32, cache_only: bool) -> Option<Bgra> {
    use windows::core::HSTRING;
    use windows::Win32::UI::Shell::{
        IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_INCACHEONLY,
        SIIGBF_THUMBNAILONLY,
    };
    unsafe {
        let factory: IShellItemImageFactory =
            SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None).ok()?;
        let mut flags = SIIGBF_BIGGERSIZEOK.0 | SIIGBF_THUMBNAILONLY.0;
        if cache_only {
            flags |= SIIGBF_INCACHEONLY.0;
        }
        shell_image(&factory, size, flags)
    }
}

/// Icon of a shell item, or of a file type ("ext:txt") that needs no existing file.
#[cfg(windows)]
pub(crate) fn icon_png(name: &Path, size: u32) -> Option<Vec<u8>> {
    use windows::core::HSTRING;
    use windows::Win32::UI::Shell::{
        ILFree, IShellItemImageFactory, SHCreateItemFromIDList, SHCreateItemFromParsingName, SHSimpleIDListFromPath,
        SIIGBF_ICONONLY,
    };
    let name = name.to_string_lossy();
    unsafe {
        let factory: IShellItemImageFactory = match name.strip_prefix("ext:") {
            Some(ext) => {
                let fake = if ext.is_empty() { r"C:\x".to_string() } else { format!(r"C:\x.{ext}") };
                let pidl = SHSimpleIDListFromPath(&HSTRING::from(fake));
                if pidl.is_null() {
                    return None;
                }
                let it = SHCreateItemFromIDList(pidl);
                ILFree(Some(pidl as *const _));
                it.ok()?
            }
            None => {
                let folder = (name == "dir:").then(|| std::env::var("windir").ok().map(|w| w + r"\Web")).flatten();
                let real = folder.as_deref().unwrap_or(&name);
                SHCreateItemFromParsingName(&HSTRING::from(real), None).ok()?
            }
        };
        encode_png(&shell_image(&factory, size, SIIGBF_ICONONLY.0)?)
    }
}

#[cfg(not(windows))]
pub(crate) fn icon_png(_name: &Path, _size: u32) -> Option<Vec<u8>> {
    None
}

#[cfg(windows)]
unsafe fn shell_image(factory: &windows::Win32::UI::Shell::IShellItemImageFactory, size: u32, flags: i32) -> Option<Bgra> {
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
        BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
    };
    use windows::Win32::UI::Shell::SIIGBF;

    unsafe {
        let side = size as i32;
        let hbmp = factory.GetImage(SIZE { cx: side, cy: side }, SIIGBF(flags)).ok()?;
        let obj = HGDIOBJ(hbmp.0);

        let result = (|| {
            let mut bm = BITMAP::default();
            if GetObjectW(obj, std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _)) == 0 {
                return None;
            }
            let (w, h) = (bm.bmWidth, bm.bmHeight.abs());
            if w <= 0 || h <= 0 || w > 4096 || h > 4096 {
                return None;
            }
            let mut bi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h, // top-down
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut px = vec![0u8; (w as usize) * (h as usize) * 4];
            let dc = CreateCompatibleDC(None);
            if dc.is_invalid() {
                return None;
            }
            let lines = GetDIBits(dc, hbmp, 0, h as u32, Some(px.as_mut_ptr() as *mut _), &mut bi, DIB_RGB_COLORS);
            let _ = DeleteDC(dc);
            if lines != h {
                return None;
            }
            Some(Bgra { w: w as u32, h: h as u32, px: unpremultiply(px) })
        })();
        let _ = DeleteObject(obj);
        result
    }
}

/// BGRA (possibly premultiplied, possibly with an all-zero alpha channel) to straight BGRA.
#[cfg(windows)]
fn unpremultiply(mut px: Vec<u8>) -> Vec<u8> {
    let no_alpha = px.as_chunks::<4>().0.iter().all(|p| p[3] == 0);
    for p in px.as_chunks_mut::<4>().0 {
        if no_alpha {
            p[3] = 255;
        } else if p[3] > 0 && p[3] < 255 {
            let a = p[3] as u32;
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    px
}

/// Box-filter downscale so the longest side is at most `max` (BIGGERSIZEOK may return larger).
#[cfg(windows)]
#[allow(unknown_lints, clippy::manual_checked_ops)]
fn downscale(img: Bgra, max: u32) -> Bgra {
    let longest = img.w.max(img.h);
    if longest <= max {
        return img;
    }
    let nw = ((img.w as u64 * max as u64) / longest as u64).max(1) as u32;
    let nh = ((img.h as u64 * max as u64) / longest as u64).max(1) as u32;
    let mut out = vec![0u8; (nw * nh * 4) as usize];
    for y in 0..nh {
        let y0 = (y as u64 * img.h as u64 / nh as u64) as u32;
        let y1 = (((y + 1) as u64 * img.h as u64 / nh as u64) as u32).max(y0 + 1);
        for x in 0..nw {
            let x0 = (x as u64 * img.w as u64 / nw as u64) as u32;
            let x1 = (((x + 1) as u64 * img.w as u64 / nw as u64) as u32).max(x0 + 1);
            let mut acc = [0u64; 4];
            for sy in y0..y1.min(img.h) {
                for sx in x0..x1.min(img.w) {
                    let i = ((sy * img.w + sx) * 4) as usize;
                    let a = img.px[i + 3] as u64;
                    // weight colour by alpha to avoid dark fringes
                    acc[0] += img.px[i] as u64 * a;
                    acc[1] += img.px[i + 1] as u64 * a;
                    acc[2] += img.px[i + 2] as u64 * a;
                    acc[3] += a;
                }
            }
            let n = ((y1.min(img.h) - y0) * (x1.min(img.w) - x0)).max(1) as u64;
            let o = ((y * nw + x) * 4) as usize;
            if acc[3] > 0 {
                for c in 0..3 {
                    out[o + c] = (acc[c] / acc[3]) as u8;
                }
            }
            out[o + 3] = (acc[3] / n) as u8;
        }
    }
    Bgra { w: nw, h: nh, px: out }
}

/// PNG via the Windows Imaging Component. Needs COM on the calling thread.
#[cfg(windows)]
fn encode_png(img: &Bgra) -> Option<Vec<u8>> {
    use std::cell::RefCell;
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_ContainerFormatPng, GUID_WICPixelFormat32bppBGRA, IWICImagingFactory,
        WICBitmapEncoderNoCache,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER, STREAM_SEEK_END, STREAM_SEEK_SET};
    use windows::Win32::UI::Shell::SHCreateMemStream;

    thread_local! {
        static FACTORY: RefCell<Option<IWICImagingFactory>> = const { RefCell::new(None) };
    }
    let factory = FACTORY.with(|f| {
        let mut f = f.borrow_mut();
        if f.is_none() {
            *f = unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }.ok();
        }
        f.clone()
    })?;
    unsafe {
        let stream = SHCreateMemStream(None)?;
        let enc = factory.CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null()).ok()?;
        enc.Initialize(&stream, WICBitmapEncoderNoCache).ok()?;
        let (mut frame, mut props) = (None, None);
        enc.CreateNewFrame(&mut frame, &mut props).ok()?;
        let frame = frame?;
        frame.Initialize(props.as_ref()).ok()?;
        frame.SetSize(img.w, img.h).ok()?;
        let mut fmt = GUID_WICPixelFormat32bppBGRA;
        frame.SetPixelFormat(&mut fmt).ok()?;
        if fmt != GUID_WICPixelFormat32bppBGRA {
            return None;
        }
        frame.WritePixels(img.h, img.w * 4, &img.px).ok()?;
        frame.Commit().ok()?;
        enc.Commit().ok()?;
        let mut len = 0u64;
        stream.Seek(0, STREAM_SEEK_END, Some(&mut len)).ok()?;
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let mut out = vec![0u8; usize::try_from(len).ok()?];
        let mut read = 0u32;
        stream.Read(out.as_mut_ptr().cast(), out.len() as u32, Some(&mut read)).ok().ok()?;
        out.truncate(read as usize);
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_urls() {
        let (p, s) = parse_request("http://thumb.localhost/C%3A%5CUsers%5Cme%5Ca%20b.jpg?s=999").unwrap();
        assert_eq!(p, PathBuf::from(r"C:\Users\me\a b.jpg"));
        assert_eq!(s, 512);
        let (p, s) = parse_request("thumb://localhost/D%3A%5Cx%25y.png?m=123&s=10").unwrap();
        assert_eq!(p, PathBuf::from(r"D:\x%y.png"));
        assert_eq!(s, 32);
        let (_, s) = parse_request("http://thumb.localhost/C%3A%5Cz.png").unwrap();
        assert_eq!(s, 256);
        assert!(parse_request("http://thumb.localhost/").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn icons() {
        assert_eq!(parse_icon("http://thumb.localhost/ext%3Atxt?s=16&i=1").unwrap(), (PathBuf::from("ext:txt"), 16));
        assert!(parse_icon("http://thumb.localhost/C%3A%5Cx.txt?s=16").is_none());
        let _com = com::init();
        for n in ["ext:txt", "ext:", "dir:", r"C:\Windows", "shell:MyComputerFolder", "shell:RecycleBinFolder"] {
            let png = icon_png(Path::new(n), 16).unwrap_or_else(|| panic!("no icon for {n}"));
            assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        }
    }

    #[test]
    fn prune_keeps_under_cap() {
        let d = std::env::temp_dir().join(format!("lumen_thumbprune_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        for i in 0..10 {
            fs::write(d.join(format!("{i}.png")), vec![0u8; 1000]).unwrap();
        }
        prune_cache(&d, 5000);
        let left: u64 = fs::read_dir(&d).unwrap().flatten().map(|e| e.metadata().unwrap().len()).sum();
        assert!(left <= 4000, "{left}");
        let _ = fs::remove_dir_all(&d);
    }

    /// Needs a desktop session with the Windows shell: `cargo test -- --ignored thumb`.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn thumb_from_shell_for_real_png() {
        let d = std::env::temp_dir().join(format!("lumen_thumbtest_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        let src = d.join("gradient.png");
        let (w, h) = (300u32, 200u32);
        let mut px = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                px.extend_from_slice(&[(x * 255 / w) as u8, (y * 255 / h) as u8, 128, 255]);
            }
        }
        let _com = com::init();
        let png_bytes = encode_png(&Bgra { w, h, px }).unwrap();
        fs::write(&src, png_bytes).unwrap();

        let out = generate_png(&src, 128, false).expect("shell returned no thumbnail");
        assert_eq!(&out[..8], b"\x89PNG\r\n\x1a\n");
        let dec = png::Decoder::new(std::io::Cursor::new(&out)).read_info().unwrap();
        let info = dec.info();
        assert!(info.width <= 128 && info.height <= 128 && info.width.max(info.height) >= 64, "{}x{}", info.width, info.height);

        // A plain text file has no real thumbnail -> None (404).
        let txt = d.join("notes.txt");
        fs::write(&txt, b"hello").unwrap();
        assert!(generate_png(&txt, 128, false).is_none());

        // Cache roundtrip through serve().
        let cache = d.join("cache");
        fs::create_dir_all(&cache).unwrap();
        let a = serve(&src, 128, &cache).unwrap();
        let b = serve(&src, 128, &cache).unwrap();
        assert_eq!(a, b);
        assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&d);
    }
}
