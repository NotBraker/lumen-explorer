//! Windows shell integration: the native context menu, file operations with the system
//! progress / conflict UI, clipboard, Open with, Properties, Quick access, shell properties,
//! and shell-namespace listings.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use windows::core::{Interface, BOOL, HRESULT, HSTRING, PCSTR, PCWSTR, PSTR, PWSTR};
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, POINT, PROPERTYKEY, WPARAM};
use windows::Win32::System::Com::{
    CoCreateInstance, CoTaskMemFree, IDataObject, IPersistFile, CLSCTX_ALL, CLSCTX_INPROC_SERVER, STGM_READ,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT};
use windows::Win32::System::Ole::{OleInitialize, OleUninitialize, CF_HDROP};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::PropertiesSystem::{
    IPropertyDescription, IPropertyDescriptionList, IPropertyStore, PSGetPropertyDescriptionByName, GPS_DEFAULT,
    PDFF_DEFAULT,
};
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::{
    CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DispatchMessageW, GetMessageW, PostMessageW,
    RegisterClassW, SetForegroundWindow, TrackPopupMenuEx, TranslateMessage, MSG, SW_SHOWNORMAL, TPM_RETURNCMD,
    TPM_RIGHTBUTTON, WM_APP, WM_DRAWITEM, WM_INITMENUPOPUP, WM_MEASUREITEM, WM_MENUCHAR, WNDCLASSW, WS_EX_TOOLWINDOW,
    WS_POPUP,
};
use windows_core::implement;

use crate::fs_ops::{entry_from, normalize, normalize_dir, normalize_item, path_str};
use crate::model::{Entry, OpFailure};
use crate::plan::{numbered_name, validate_name};

type Res<T> = Result<T, String>;

/// System.Home.IsPinned and System.PropList.PreviewDetails.
const PKEY_HOME_PINNED: PROPERTYKEY = PROPERTYKEY {
    fmtid: windows::core::GUID::from_u128(0x30C8EEF4_A832_41E2_AB32_E3C3CA28FD29),
    pid: 4,
};
const PKEY_PREVIEW_DETAILS: PROPERTYKEY = PROPERTYKEY {
    fmtid: windows::core::GUID::from_u128(0xC9944A21_A406_48FE_8225_AEC7E24C211B),
    pid: 8,
};

fn msg(e: windows::core::Error) -> String {
    e.message()
}

fn take_pwstr(p: PWSTR) -> String {
    if p.is_null() {
        return String::new();
    }
    // SAFETY: shell APIs return a NUL-terminated CoTaskMem string that we own.
    unsafe {
        let s = p.to_string().unwrap_or_default();
        CoTaskMemFree(Some(p.0 as *const _));
        s
    }
}

// ---------------------------------------------------------------------------
// threads
// ---------------------------------------------------------------------------

struct Ole(bool);
impl Ole {
    fn init() -> Self {
        Ole(unsafe { OleInitialize(None) }.is_ok())
    }
}
impl Drop for Ole {
    fn drop(&mut self) {
        if self.0 {
            unsafe { OleUninitialize() }
        }
    }
}

/// Runs `f` on a fresh OLE STA thread (long operations with their own UI).
fn on_fresh_sta<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Res<T> {
    std::thread::spawn(move || {
        let _ole = Ole::init();
        f()
    })
    .join()
    .map_err(|_| "The operation stopped unexpectedly".to_string())
}

const WM_JOB: u32 = WM_APP + 1;
type Job = Box<dyn FnOnce() + Send>;

thread_local! {
    /// The context menu currently tracked on the shell thread (submenus need its messages).
    static MENU: RefCell<Option<IContextMenu>> = const { RefCell::new(None) };
}

unsafe extern "system" fn wndproc(hwnd: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match m {
        WM_JOB => {
            // SAFETY: the pointer comes from `on_ui`, boxed exactly once.
            let job = unsafe { Box::from_raw(w.0 as *mut Job) };
            job();
            LRESULT(0)
        }
        WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR => {
            let menu = MENU.with(|c| c.borrow().clone());
            if let Some(menu) = menu {
                if let Ok(m3) = menu.cast::<IContextMenu3>() {
                    let mut r = LRESULT(0);
                    if unsafe { m3.HandleMenuMsg2(m, w, l, Some(&mut r)) }.is_ok() {
                        return if m == WM_INITMENUPOPUP { LRESULT(0) } else { r };
                    }
                } else if let Ok(m2) = menu.cast::<IContextMenu2>() {
                    if unsafe { m2.HandleMenuMsg(m, w, l) }.is_ok() {
                        return LRESULT(if m == WM_INITMENUPOPUP { 0 } else { 1 });
                    }
                }
            }
            unsafe { DefWindowProcW(hwnd, m, w, l) }
        }
        _ => unsafe { DefWindowProcW(hwnd, m, w, l) },
    }
}

/// Lets classic popup menus follow the system dark theme (undocumented uxtheme exports, the
/// ones Explorer itself uses; ignored if missing).
unsafe fn allow_dark_menus(hwnd: HWND) {
    use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
    if crate::theme::build() < 18362 {
        return;
    }
    unsafe {
        let Ok(lib) = LoadLibraryW(windows::core::w!("uxtheme.dll")) else { return };
        let ord = |n: usize| GetProcAddress(lib, PCSTR(n as *const u8));
        if let Some(f) = ord(135) {
            let set_preferred_app_mode: extern "system" fn(i32) -> i32 = std::mem::transmute(f);
            set_preferred_app_mode(1);
        }
        if let Some(f) = ord(133) {
            let allow_for_window: extern "system" fn(HWND, BOOL) -> BOOL = std::mem::transmute(f);
            let _ = allow_for_window(hwnd, BOOL(1));
        }
        if let Some(f) = ord(136) {
            let flush: extern "system" fn() = std::mem::transmute(f);
            flush();
        }
    }
}

/// Hidden window of the long-lived shell UI thread (its message loop also serves the
/// modeless dialogs shell verbs open).
fn ui_window() -> Res<isize> {
    static WIN: OnceLock<Option<isize>> = OnceLock::new();
    WIN.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("shell-ui".into())
            .spawn(move || unsafe {
                let _ole = Ole::init();
                let class = windows::core::w!("LumenShellHost");
                let wc = WNDCLASSW { lpfnWndProc: Some(wndproc), lpszClassName: class, ..Default::default() };
                RegisterClassW(&wc);
                let made = CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    class,
                    PCWSTR::null(),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    None,
                    None,
                    None,
                    None,
                );
                let Ok(h) = made else {
                    let _ = tx.send(None);
                    return;
                };
                allow_dark_menus(h);
                let _ = tx.send(Some(h.0 as isize));
                let mut m = MSG::default();
                while GetMessageW(&mut m, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&m);
                    DispatchMessageW(&m);
                }
            })
            .ok()?;
        rx.recv().ok().flatten()
    })
    .ok_or_else(|| "Couldn't start the shell thread".into())
}

/// Runs `f(hidden window)` on the shell UI thread.
fn on_ui<T: Send + 'static>(f: impl FnOnce(HWND) -> T + Send + 'static) -> Res<T> {
    let win = ui_window()?;
    let (tx, rx) = mpsc::channel();
    let job: Job = Box::new(move || {
        let _ = tx.send(f(HWND(win as *mut _)));
    });
    let raw = Box::into_raw(Box::new(job));
    unsafe {
        if let Err(e) = PostMessageW(Some(HWND(win as *mut _)), WM_JOB, WPARAM(raw as usize), LPARAM(0)) {
            drop(Box::from_raw(raw));
            return Err(msg(e));
        }
    }
    rx.recv().map_err(|_| "The shell thread stopped".into())
}

// ---------------------------------------------------------------------------
// shell items
// ---------------------------------------------------------------------------

struct Pidl(*mut ITEMIDLIST);
impl Drop for Pidl {
    fn drop(&mut self) {
        unsafe { ILFree(Some(self.0 as *const _)) }
    }
}

fn parse(name: &str) -> Res<Pidl> {
    let mut p = std::ptr::null_mut();
    unsafe { SHParseDisplayName(&HSTRING::from(name), None, &mut p, 0, None) }
        .map_err(|e| format!("Cannot open '{name}': {}", msg(e)))?;
    Ok(Pidl(p))
}

fn item(name: &str) -> Res<IShellItem> {
    unsafe { SHCreateItemFromParsingName(&HSTRING::from(name), None) }
        .map_err(|e| format!("Cannot open '{name}': {}", msg(e)))
}

fn item_array(paths: &[String]) -> Res<IShellItemArray> {
    if paths.is_empty() {
        return Err("Nothing selected".into());
    }
    let pidls = paths.iter().map(|p| parse(p)).collect::<Res<Vec<_>>>()?;
    let raw: Vec<*const ITEMIDLIST> = pidls.iter().map(|p| p.0 as *const _).collect();
    unsafe { SHCreateShellItemArrayFromIDLists(&raw) }.map_err(msg)
}

fn data_object(paths: &[String]) -> Res<IDataObject> {
    unsafe { item_array(paths)?.BindToHandler(None, &BHID_DataObject) }.map_err(msg)
}

fn display(it: &IShellItem, kind: SIGDN) -> Option<String> {
    unsafe { it.GetDisplayName(kind) }.ok().map(take_pwstr)
}

fn children(parent: &str) -> Res<Vec<IShellItem>> {
    let it = item(parent)?;
    let mut out = Vec::new();
    unsafe {
        let en: IEnumShellItems = it.BindToHandler(None, &BHID_EnumItems).map_err(msg)?;
        loop {
            let mut one = [None];
            let mut n = 0u32;
            if en.Next(&mut one, Some(&mut n)).is_err() || n == 0 {
                break;
            }
            out.extend(one.into_iter().flatten());
            if out.len() >= 5000 {
                break;
            }
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// context menu and verbs
// ---------------------------------------------------------------------------

const ID_FIRST: u32 = 1;
const ID_LAST: u32 = 0x7FFF;

fn menu_for(paths: &[String]) -> Res<IContextMenu> {
    unsafe { item_array(paths)?.BindToHandler(None, &BHID_SFUIObject) }.map_err(msg)
}

fn background_menu(dir: &str, hwnd: HWND) -> Res<IContextMenu> {
    unsafe {
        let f: IShellFolder = item(dir)?.BindToHandler(None, &BHID_SFObject).map_err(msg)?;
        f.CreateViewObject(hwnd).map_err(msg)
    }
}

unsafe fn command_verb(menu: &IContextMenu, id: u32) -> String {
    let mut buf = [0u16; 260];
    const GCS_VERBW: u32 = 4;
    let r = unsafe {
        menu.GetCommandString(id as usize, GCS_VERBW, None, PSTR(buf.as_mut_ptr() as *mut u8), buf.len() as u32)
    };
    if r.is_err() {
        return String::new();
    }
    let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
    String::from_utf16_lossy(&buf[..n])
}

/// Shows the classic Windows context menu at physical screen coordinates. `paths` empty =
/// the folder background. Returns the chosen verb; "rename", "delete", "cut" and "copy" are
/// left to the caller (so undo and inline rename work), everything else has been invoked.
pub fn context_menu(paths: Vec<String>, dir: String, x: i32, y: i32, extended: bool, owner: isize) -> Res<String> {
    on_ui(move |host| unsafe {
        let background = paths.is_empty();
        let menu = if background { background_menu(&dir, host)? } else { menu_for(&paths)? };
        let hm = CreatePopupMenu().map_err(msg)?;
        let mut flags = CMF_NORMAL;
        if background {
            flags |= CMF_NODEFAULT;
        } else {
            flags |= CMF_CANRENAME | CMF_ITEMMENU;
        }
        if extended {
            flags |= CMF_EXTENDEDVERBS;
        }
        let hr = menu.QueryContextMenu(hm, 0, ID_FIRST, ID_LAST, flags);
        if hr.is_err() {
            let _ = DestroyMenu(hm);
            return Err(hr.message());
        }
        MENU.with(|c| *c.borrow_mut() = Some(menu.clone()));
        let _ = SetForegroundWindow(host);
        let cmd = TrackPopupMenuEx(hm, (TPM_RETURNCMD | TPM_RIGHTBUTTON).0, x, y, host, None).0;
        MENU.with(|c| *c.borrow_mut() = None);
        let _ = SetForegroundWindow(HWND(owner as *mut _));
        let result = if cmd < ID_FIRST as i32 {
            Ok(String::new())
        } else {
            let id = cmd as u32 - ID_FIRST;
            let verb = command_verb(&menu, id);
            if !background && matches!(verb.to_lowercase().as_str(), "rename" | "delete" | "cut" | "copy") {
                Ok(verb.to_lowercase())
            } else {
                invoke(&menu, PCSTR(id as usize as *const u8), PCWSTR(id as usize as *const u16), &dir, owner, x, y)
                    .map(|_| if verb.is_empty() { "invoked".into() } else { verb })
            }
        };
        let _ = DestroyMenu(hm);
        result
    })?
}

unsafe fn invoke(menu: &IContextMenu, a: PCSTR, w: PCWSTR, dir: &str, owner: isize, x: i32, y: i32) -> Res<()> {
    let wdir = HSTRING::from(dir);
    let info = CMINVOKECOMMANDINFOEX {
        cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
        fMask: SEE_MASK_UNICODE | CMIC_MASK_PTINVOKE,
        hwnd: HWND(owner as *mut _),
        lpVerb: a,
        lpVerbW: w,
        lpDirectoryW: PCWSTR(wdir.as_ptr()),
        nShow: SW_SHOWNORMAL.0,
        ptInvoke: POINT { x, y },
        ..Default::default()
    };
    let r = unsafe { menu.InvokeCommand(&info as *const _ as *const CMINVOKECOMMANDINFO) };
    r.or_else(|e| {
        // Cancelled by the user in a dialog the verb showed: not an error.
        if e.code() == HRESULT::from_win32(1223) {
            Ok(())
        } else {
            Err(msg(e))
        }
    })
}

unsafe fn invoke_named(menu: &IContextMenu, verb: &str, dir: &str, owner: isize) -> Res<()> {
    unsafe {
        let hm = CreatePopupMenu().map_err(msg)?;
        // Some handlers only resolve verbs after a query.
        let _ = menu.QueryContextMenu(hm, 0, ID_FIRST, ID_LAST, CMF_NORMAL | CMF_EXTENDEDVERBS);
        let a = std::ffi::CString::new(verb).map_err(|e| e.to_string())?;
        let w = HSTRING::from(verb);
        let r = invoke(menu, PCSTR(a.as_ptr() as *const u8), PCWSTR(w.as_ptr()), dir, owner, 0, 0);
        let _ = DestroyMenu(hm);
        r
    }
}

/// Runs a canonical shell verb ("runas", "print", "edit", "pintohome", "Windows.ModernShare"…).
pub fn invoke_verb(paths: Vec<String>, verb: String, owner: isize) -> Res<()> {
    on_ui(move |_| unsafe {
        let menu = menu_for(&paths)?;
        let dir = Path::new(&paths[0]).parent().map(path_str).unwrap_or_default();
        invoke_named(&menu, &verb, &dir, owner)
    })?
}

/// Removes a folder from Quick access (the verb only exists on the Quick access item itself).
pub fn unpin_home(path: String, owner: isize) -> Res<()> {
    on_ui(move |_| unsafe {
        for it in children(QUICK_ACCESS)? {
            if display(&it, SIGDN_FILESYSPATH).is_some_and(|p| p.eq_ignore_ascii_case(&path)) {
                let menu: IContextMenu = it.BindToHandler(None, &BHID_SFUIObject).map_err(msg)?;
                return invoke_named(&menu, "unpinfromhome", "", owner);
            }
        }
        Err("That folder isn't in Quick access".into())
    })?
}

// ---------------------------------------------------------------------------
// file operations
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct FileOpItem {
    pub from: String,
    /// Destination folder (copy / move).
    #[serde(default)]
    pub dest: String,
    /// New name at the destination.
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct FileOpDone {
    pub from: String,
    /// Where the item ended up ("" when permanently deleted / unknown).
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct FileOpResult {
    pub done: Vec<FileOpDone>,
    pub failed: Vec<OpFailure>,
    pub aborted: bool,
}

type Log = Arc<Mutex<Vec<(FileOpDone, HRESULT)>>>;

#[implement(IFileOperationProgressSink)]
struct Sink {
    log: Log,
}

type Item<'a> = windows_core::Ref<'a, IShellItem>;
type Wr = windows_core::Result<()>;

impl Sink {
    fn push(&self, src: Item, hr: HRESULT, new: Item) -> Wr {
        let name = |r: Item| r.as_ref().and_then(|i| display(i, SIGDN_DESKTOPABSOLUTEPARSING)).unwrap_or_default();
        if let Ok(mut l) = self.log.lock() {
            l.push((FileOpDone { from: name(src), to: name(new) }, hr));
        }
        Ok(())
    }
}

#[allow(non_snake_case)]
impl IFileOperationProgressSink_Impl for Sink_Impl {
    fn StartOperations(&self) -> Wr {
        Ok(())
    }
    fn FinishOperations(&self, _: HRESULT) -> Wr {
        Ok(())
    }
    fn PreRenameItem(&self, _: u32, _: Item, _: &PCWSTR) -> Wr {
        Ok(())
    }
    fn PostRenameItem(&self, _: u32, src: Item, _: &PCWSTR, hr: HRESULT, new: Item) -> Wr {
        self.push(src, hr, new)
    }
    fn PreMoveItem(&self, _: u32, _: Item, _: Item, _: &PCWSTR) -> Wr {
        Ok(())
    }
    fn PostMoveItem(&self, _: u32, src: Item, _: Item, _: &PCWSTR, hr: HRESULT, new: Item) -> Wr {
        self.push(src, hr, new)
    }
    fn PreCopyItem(&self, _: u32, _: Item, _: Item, _: &PCWSTR) -> Wr {
        Ok(())
    }
    fn PostCopyItem(&self, _: u32, src: Item, _: Item, _: &PCWSTR, hr: HRESULT, new: Item) -> Wr {
        self.push(src, hr, new)
    }
    fn PreDeleteItem(&self, _: u32, _: Item) -> Wr {
        Ok(())
    }
    fn PostDeleteItem(&self, _: u32, src: Item, hr: HRESULT, new: Item) -> Wr {
        self.push(src, hr, new)
    }
    fn PreNewItem(&self, _: u32, _: Item, _: &PCWSTR) -> Wr {
        Ok(())
    }
    fn PostNewItem(&self, _: u32, _: Item, _: &PCWSTR, _: &PCWSTR, _: u32, _: HRESULT, _: Item) -> Wr {
        Ok(())
    }
    fn UpdateProgress(&self, _: u32, _: u32) -> Wr {
        Ok(())
    }
    fn ResetTimer(&self) -> Wr {
        Ok(())
    }
    fn PauseTimer(&self) -> Wr {
        Ok(())
    }
    fn ResumeTimer(&self) -> Wr {
        Ok(())
    }
}

/// Copy / move / recycle / delete through `IFileOperation`, so the user gets the real Windows
/// progress window, "Replace or skip files" dialog and elevation prompt.
/// `kind`: "copy" | "move" | "recycle" | "delete". `owner` 0 = no UI at all (tests).
pub fn file_op(kind: String, items: Vec<FileOpItem>, confirm: bool, owner: isize) -> Res<FileOpResult> {
    on_fresh_sta(move || unsafe {
        let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL).map_err(msg)?;
        let mut flags = FOF_NOCONFIRMMKDIR;
        match kind.as_str() {
            "recycle" => {
                flags |= FOF_ALLOWUNDO | FOFX_RECYCLEONDELETE | FOFX_ADDUNDORECORD | FOF_WANTNUKEWARNING;
                if !confirm {
                    flags |= FOF_NOCONFIRMATION;
                }
            }
            "copy" | "move" => flags |= FOF_ALLOWUNDO | FOFX_ADDUNDORECORD,
            "delete" => {}
            _ => return Err(format!("Unknown operation '{kind}'")),
        }
        // Copying next to the original makes "name - Copy", like Explorer.
        let same_dir = |i: &FileOpItem| {
            Path::new(&i.from)
                .parent()
                .is_some_and(|p| path_str(p).trim_end_matches('\\').eq_ignore_ascii_case(i.dest.trim_end_matches('\\')))
        };
        if kind == "copy" && items.iter().all(same_dir) {
            flags |= FOF_RENAMEONCOLLISION;
        }
        if owner == 0 {
            flags |= FOF_NO_UI;
        } else {
            op.SetOwnerWindow(HWND(owner as *mut _)).map_err(msg)?;
        }
        op.SetOperationFlags(flags).map_err(msg)?;

        let log: Log = Arc::new(Mutex::new(Vec::new()));
        let sink: IFileOperationProgressSink = Sink { log: log.clone() }.into();
        let mut out = FileOpResult::default();
        let mut tops = std::collections::HashSet::new();
        for i in &items {
            let mut add = || -> Res<()> {
                let path = path_str(&normalize_item(&i.from)?);
                let src = item(&path)?;
                tops.insert(path.to_lowercase());
                if kind != "copy" && kind != "move" {
                    return op.DeleteItem(&src, &sink).map_err(msg);
                }
                let dest = item(&path_str(&normalize_dir(&i.dest)?))?;
                let name = match &i.name {
                    Some(n) => {
                        validate_name(n)?;
                        Some(HSTRING::from(n.as_str()))
                    }
                    None => None,
                };
                let name = name.as_ref().map_or(PCWSTR::null(), |h| PCWSTR(h.as_ptr()));
                if kind == "copy" {
                    op.CopyItem(&src, &dest, name, &sink).map_err(msg)
                } else {
                    op.MoveItem(&src, &dest, name, &sink).map_err(msg)
                }
            };
            if let Err(error) = add() {
                out.failed.push(OpFailure { item: i.from.clone(), error });
            }
        }
        if out.failed.len() < items.len() {
            let r = op.PerformOperations();
            out.aborted = op.GetAnyOperationsAborted().map(|b| b.as_bool()).unwrap_or(false);
            if let (Err(e), false) = (r, out.aborted) {
                out.failed.push(OpFailure { item: String::new(), error: msg(e) });
            }
        }
        let log = log.lock().map(|l| l.clone()).unwrap_or_default();
        for (d, hr) in log {
            if !tops.contains(&d.from.to_lowercase()) {
                continue; // a child of a copied folder
            }
            // Skipped items report success codes (COPYENGINE_S_USER_IGNORED, _USER_RETRY).
            if hr.is_err() {
                if !out.aborted {
                    out.failed.push(OpFailure { item: d.from, error: hr.message() });
                }
            } else if !matches!(hr.0, 0x0027_0005 | 0x0027_0004) {
                out.done.push(d);
            }
        }
        Ok(out)
    })?
}

// ---------------------------------------------------------------------------
// clipboard
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
pub struct ClipFiles {
    pub paths: Vec<String>,
    pub cut: bool,
}

struct Clipboard;
impl Clipboard {
    fn open(hwnd: HWND) -> Res<Self> {
        for _ in 0..20 {
            if unsafe { OpenClipboard(Some(hwnd)) }.is_ok() {
                return Ok(Clipboard);
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        Err("The clipboard is in use by another app".into())
    }
}
impl Drop for Clipboard {
    fn drop(&mut self) {
        let _ = unsafe { CloseClipboard() };
    }
}

fn drop_effect_format() -> u32 {
    unsafe { RegisterClipboardFormatW(windows::core::w!("Preferred DropEffect")) }
}

unsafe fn put(format: u32, bytes: &[u8]) -> Res<()> {
    unsafe {
        let h = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len()).map_err(msg)?;
        let p = GlobalLock(h);
        if p.is_null() {
            let _ = GlobalFree(Some(h));
            return Err("Out of memory".into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), p as *mut u8, bytes.len());
        let _ = GlobalUnlock(h);
        if let Err(e) = SetClipboardData(format, Some(HANDLE(h.0))) {
            let _ = GlobalFree(Some(h));
            return Err(msg(e));
        }
        Ok(())
    }
}

/// CF_HDROP payload: a DROPFILES header, then double-NUL-terminated UTF-16 paths.
fn hdrop_bytes(paths: &[String]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&20u32.to_le_bytes()); // pFiles
    out.extend_from_slice(&[0; 12]); // pt, fNC
    out.extend_from_slice(&1u32.to_le_bytes()); // fWide
    for p in paths {
        for u in p.encode_utf16().chain(std::iter::once(0)) {
            out.extend_from_slice(&u.to_le_bytes());
        }
    }
    out.extend_from_slice(&[0, 0]);
    out
}

/// Puts files on the Windows clipboard (paste works in every app). Empty = clear.
pub fn clip_set(paths: Vec<String>, cut: bool) -> Res<()> {
    on_ui(move |host| unsafe {
        let _c = Clipboard::open(host)?;
        EmptyClipboard().map_err(msg)?;
        if paths.is_empty() {
            return Ok(());
        }
        put(CF_HDROP.0 as u32, &hdrop_bytes(&paths))?;
        let effect: u32 = if cut { 2 } else { 5 }; // MOVE, or COPY | LINK
        put(drop_effect_format(), &effect.to_le_bytes())
    })?
}

pub fn clip_get() -> Res<ClipFiles> {
    on_ui(move |host| unsafe {
        if IsClipboardFormatAvailable(CF_HDROP.0 as u32).is_err() {
            return Ok(ClipFiles::default());
        }
        let _c = Clipboard::open(host)?;
        let h = GetClipboardData(CF_HDROP.0 as u32).map_err(msg)?;
        let drop = HDROP(h.0);
        let n = DragQueryFileW(drop, u32::MAX, None);
        let mut paths = Vec::new();
        for i in 0..n {
            let len = DragQueryFileW(drop, i, None) as usize;
            let mut buf = vec![0u16; len + 1];
            DragQueryFileW(drop, i, Some(&mut buf));
            paths.push(String::from_utf16_lossy(&buf[..len]));
        }
        let mut cut = false;
        if let Ok(h) = GetClipboardData(drop_effect_format()) {
            let g = HGLOBAL(h.0);
            let p = GlobalLock(g) as *const u32;
            if !p.is_null() {
                cut = p.read_unaligned() & 2 != 0;
                let _ = GlobalUnlock(g);
            }
        }
        Ok(ClipFiles { paths, cut })
    })?
}

// ---------------------------------------------------------------------------
// Open with / Properties
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct AppHandler {
    pub name: String,
    /// Handler id (usually the exe path).
    pub id: String,
}

fn handlers(path: &str) -> Res<Vec<IAssocHandler>> {
    let ext = Path::new(path).extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    if ext.is_empty() {
        return Ok(Vec::new());
    }
    unsafe {
        let en = SHAssocEnumHandlers(&HSTRING::from(ext), ASSOC_FILTER_RECOMMENDED).map_err(msg)?;
        let mut out = Vec::new();
        loop {
            let mut one = [None];
            let mut n = 0;
            if en.Next(&mut one, Some(&mut n)).is_err() || n == 0 || out.len() > 30 {
                break;
            }
            out.extend(one.into_iter().flatten());
        }
        Ok(out)
    }
}

pub fn open_with_list(path: String) -> Res<Vec<AppHandler>> {
    on_fresh_sta(move || {
        Ok(handlers(&path)?
            .iter()
            .filter_map(|h| unsafe {
                Some(AppHandler { name: take_pwstr(h.GetUIName().ok()?), id: take_pwstr(h.GetName().ok()?) })
            })
            .collect())
    })?
}

pub fn open_with(paths: Vec<String>, id: String) -> Res<()> {
    on_ui(move |_| unsafe {
        let first = paths.first().ok_or("Nothing selected")?;
        for h in handlers(first)? {
            if h.GetName().map(take_pwstr).unwrap_or_default() == id {
                return h.Invoke(&data_object(&paths)?).map_err(msg);
            }
        }
        Err("That app is no longer available".into())
    })?
}

pub fn open_with_dialog(path: String, owner: isize) -> Res<()> {
    on_ui(move |_| unsafe {
        let w = HSTRING::from(path);
        let info = OPENASINFO {
            pcszFile: PCWSTR(w.as_ptr()),
            pcszClass: PCWSTR::null(),
            oaifInFlags: OAIF_EXEC | OAIF_HIDE_REGISTRATION,
        };
        let _ = SHOpenWithDialog(Some(HWND(owner as *mut _)), &info); // cancel is an error; ignore
    })
}

/// The real Windows Properties window.
pub fn show_properties(paths: Vec<String>, owner: isize) -> Res<()> {
    on_ui(move |_| unsafe {
        if let [one] = paths.as_slice() {
            let w = HSTRING::from(one.as_str());
            if !one.starts_with("::")
                && SHObjectProperties(Some(HWND(owner as *mut _)), SHOP_FILEPATH, &w, PCWSTR::null()).as_bool()
            {
                return Ok(());
            }
        }
        SHMultiFileProperties(&data_object(&paths)?, 0).map_err(msg)
    })?
}

// ---------------------------------------------------------------------------
// names and properties
// ---------------------------------------------------------------------------

/// Windows' type name for each extension ("txt" -> "Text Document"); "/" = folder, "" = no extension.
pub fn type_names(exts: Vec<String>) -> Res<Vec<String>> {
    use windows::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL};
    on_fresh_sta(move || {
        exts.iter()
            .map(|e| unsafe {
                let (name, attr) = match e.as_str() {
                    "/" => ("x".to_string(), FILE_ATTRIBUTE_DIRECTORY),
                    "" => ("x".to_string(), FILE_ATTRIBUTE_NORMAL),
                    e => (format!("x.{e}"), FILE_ATTRIBUTE_NORMAL),
                };
                let mut info = SHFILEINFOW::default();
                SHGetFileInfoW(
                    &HSTRING::from(name),
                    attr,
                    Some(&mut info),
                    std::mem::size_of::<SHFILEINFOW>() as u32,
                    SHGFI_TYPENAME | SHGFI_USEFILEATTRIBUTES,
                );
                let n = info.szTypeName.iter().position(|&c| c == 0).unwrap_or(0);
                String::from_utf16_lossy(&info.szTypeName[..n])
            })
            .collect()
    })
}

fn format_prop(pd: &IPropertyDescription, store: &IPropertyStore) -> Option<String> {
    unsafe {
        let mut key = PROPERTYKEY::default();
        pd.GetPropertyKey(&mut key).ok()?;
        let v = store.GetValue(&key).ok()?;
        let s = take_pwstr(pd.FormatForDisplay(&v, PDFF_DEFAULT).ok()?);
        // Windows puts bidi marks around dates.
        let s: String = s.chars().filter(|c| !matches!(c, '\u{200e}' | '\u{200f}')).collect();
        (!s.trim().is_empty()).then_some(s)
    }
}

fn prop_store(path: &str) -> Res<(IShellItem2, IPropertyStore)> {
    unsafe {
        let it: IShellItem2 = item(path)?.cast().map_err(msg)?;
        let store = it.GetPropertyStore(GPS_DEFAULT).map_err(msg)?;
        Ok((it, store))
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DetailProp {
    pub label: String,
    pub value: String,
}

/// The properties Explorer's details pane shows for this file type, formatted by Windows.
pub fn item_details(path: String) -> Res<Vec<DetailProp>> {
    on_fresh_sta(move || unsafe {
        let (it, store) = prop_store(&path)?;
        let list: IPropertyDescriptionList = it.GetPropertyDescriptionList(&PKEY_PREVIEW_DETAILS).map_err(msg)?;
        let mut out = Vec::new();
        for i in 0..list.GetCount().map_err(msg)? {
            let Ok(pd) = list.GetAt::<IPropertyDescription>(i) else { continue };
            let Some(value) = format_prop(&pd, &store) else { continue };
            let label = pd.GetDisplayName().map(take_pwstr).unwrap_or_default();
            if !label.is_empty() {
                out.push(DetailProp { label, value });
            }
        }
        Ok(out)
    })?
}

fn property_by_name(name: &str) -> Option<IPropertyDescription> {
    let mut p = std::ptr::null_mut();
    unsafe {
        PSGetPropertyDescriptionByName(&HSTRING::from(name), &IPropertyDescription::IID, &mut p).ok()?;
        (!p.is_null()).then(|| IPropertyDescription::from_raw(p))
    }
}

/// Formatted property values (`names` = canonical names such as "System.Image.Dimensions").
pub fn item_props(paths: Vec<String>, names: Vec<String>) -> Res<Vec<Vec<String>>> {
    on_fresh_sta(move || {
        let pds: Vec<Option<IPropertyDescription>> =
            names.iter().map(|n| property_by_name(n)).collect();
        paths
            .iter()
            .map(|p| {
                let store = prop_store(p).ok().map(|s| s.1);
                pds.iter()
                    .map(|pd| match (pd, &store) {
                        (Some(pd), Some(s)) => format_prop(pd, s).unwrap_or_default(),
                        _ => String::new(),
                    })
                    .collect()
            })
            .collect()
    })
}

// ---------------------------------------------------------------------------
// namespace listings
// ---------------------------------------------------------------------------

const QUICK_ACCESS: &str = "shell:::{679F85CB-0220-4080-B29B-5540CC05AAB6}";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeItem {
    pub entry: Entry,
    pub pinned: bool,
}

/// Quick access folders and recent files, exactly as Windows keeps them.
pub fn home_items() -> Res<Vec<HomeItem>> {
    on_fresh_sta(|| {
        let mut out = Vec::new();
        for it in children(QUICK_ACCESS)? {
            let Some(path) = display(&it, SIGDN_FILESYSPATH) else { continue };
            let p = PathBuf::from(&path);
            let Ok(md) = std::fs::metadata(&p) else { continue };
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.clone());
            let mut entry = entry_from(p.parent().unwrap_or(&p), name, &md);
            entry.path = path;
            if entry.is_dir {
                // Localized names.
                if let Some(n) = display(&it, SIGDN_NORMALDISPLAY).filter(|n| !n.is_empty()) {
                    entry.name = n;
                }
            }
            let pinned = it
                .cast::<IShellItem2>()
                .and_then(|i| unsafe { i.GetBool(&PKEY_HOME_PINNED) })
                .map(|b| b.as_bool())
                .unwrap_or(false);
            out.push(HomeItem { entry, pinned });
        }
        Ok(out)
    })?
}

/// Children of a shell namespace folder that have a network path (Network, `\\server`).
pub fn shell_list(name: String) -> Res<Vec<Entry>> {
    on_fresh_sta(move || {
        Ok(children(&name)?
            .iter()
            .filter_map(|it| {
                let path = display(it, SIGDN_DESKTOPABSOLUTEPARSING).filter(|p| p.starts_with("\\\\"))?;
                let name = display(it, SIGDN_NORMALDISPLAY).unwrap_or_else(|| path.clone());
                Some(Entry { name, path, is_dir: true, ..Default::default() })
            })
            .collect())
    })?
}

pub fn empty_recycle_bin(owner: isize) -> Res<()> {
    on_ui(move |_| unsafe {
        // Shows the standard confirmation; cancelling or an empty bin is not an error.
        let _ = SHEmptyRecycleBinW(Some(HWND(owner as *mut _)), PCWSTR::null(), 0);
    })
}

// ---------------------------------------------------------------------------
// shortcuts, running things
// ---------------------------------------------------------------------------

/// Creates "<name> - Shortcut.lnk" for each target in `dest`. Returns the new paths.
pub fn create_shortcuts(targets: Vec<String>, dest: String) -> Res<Vec<String>> {
    on_fresh_sta(move || {
        let dest = normalize_dir(&dest)?;
        let mut out = Vec::new();
        for t in &targets {
            let src = normalize_item(t)?;
            let stem = src
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| path_str(&src).replace([':', '\\'], ""));
            let name = format!("{stem} - Shortcut.lnk");
            let mut link = dest.join(&name);
            let mut n = 2;
            while std::fs::symlink_metadata(&link).is_ok() {
                link = dest.join(numbered_name(&name, false, n));
                n += 1;
            }
            unsafe {
                let sl: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(msg)?;
                sl.SetPath(&HSTRING::from(src.as_os_str())).map_err(msg)?;
                if let Some(par) = src.parent() {
                    let _ = sl.SetWorkingDirectory(&HSTRING::from(par.as_os_str()));
                }
                let pf: IPersistFile = sl.cast().map_err(msg)?;
                pf.Save(&HSTRING::from(link.as_os_str()), true)
                    .map_err(|e| format!("Couldn't create the shortcut: {}", msg(e)))?;
            }
            out.push(path_str(&link));
        }
        Ok(out)
    })?
}

/// Target of a .lnk file (None when it has no filesystem target).
pub fn link_target(path: String) -> Res<Option<String>> {
    on_fresh_sta(move || unsafe {
        let sl: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(msg)?;
        let pf: IPersistFile = sl.cast().map_err(msg)?;
        pf.Load(&HSTRING::from(path), STGM_READ).map_err(msg)?;
        let mut buf = [0u16; 1024];
        sl.GetPath(&mut buf, std::ptr::null_mut(), 0).map_err(msg)?;
        let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
        Ok((n > 0).then(|| String::from_utf16_lossy(&buf[..n])))
    })?
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Resolved {
    /// Folder to navigate to.
    pub path: Option<String>,
    /// File inside `path` to open.
    pub file: Option<String>,
    /// Something was launched instead.
    pub launched: bool,
}

fn expand_env(s: &str) -> String {
    use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
    let mut buf = vec![0u16; 4096];
    let n = unsafe { ExpandEnvironmentStringsW(&HSTRING::from(s), Some(&mut buf)) } as usize;
    if n == 0 || n > buf.len() {
        return s.into();
    }
    String::from_utf16_lossy(&buf[..n - 1])
}

fn run(file: &str, args: &str, cwd: &str) -> bool {
    let (f, a, d) = (HSTRING::from(file), HSTRING::from(args), HSTRING::from(cwd));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC,
        lpFile: PCWSTR(f.as_ptr()),
        lpParameters: PCWSTR(a.as_ptr()),
        lpDirectory: PCWSTR(d.as_ptr()),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut info) }.is_ok()
}

/// What Explorer's address bar does with typed text: environment variables, `shell:` names,
/// relative paths, URLs and commands such as `cmd`.
pub fn resolve_input(text: String, cwd: String) -> Res<Resolved> {
    on_fresh_sta(move || {
        let mut t = expand_env(text.trim().trim_matches('"'));
        if t.is_empty() {
            return Err("Nothing typed".into());
        }
        if t.len() == 2 && t.ends_with(':') {
            t.push('\\');
        }
        let not_found = format!("Windows can't find '{t}'. Check the spelling and try again.");
        let lower = t.to_lowercase();
        if lower.starts_with("shell:") || t.starts_with("::{") {
            let it = item(&t)?;
            if let Some(p) = display(&it, SIGDN_FILESYSPATH) {
                return Ok(Resolved { path: Some(p), ..Default::default() });
            }
            let launched = run("explorer.exe", &format!("\"{t}\""), "");
            return Ok(Resolved { launched, ..Default::default() });
        }
        let is_url = lower.starts_with("http://") || lower.starts_with("https://");
        if !is_url {
            let abs = t.as_bytes().get(1) == Some(&b':') || t.starts_with("\\\\");
            let candidate = if abs { t.clone() } else { path_str(&Path::new(&cwd).join(t.trim_start_matches(['\\', '/']))) };
            if let Some(p) = (abs || !cwd.is_empty()).then(|| normalize(&candidate).ok()).flatten() {
                return Ok(if p.is_dir() {
                    Resolved { path: Some(path_str(&p)), ..Default::default() }
                } else {
                    Resolved { path: p.parent().map(path_str), file: Some(path_str(&p)), launched: false }
                });
            }
            if abs {
                return Err(not_found);
            }
        }
        let (file, args) = if is_url { (t.as_str(), "") } else { t.split_once(' ').unwrap_or((&t, "")) };
        if run(file, args, &cwd) {
            return Ok(Resolved { launched: true, ..Default::default() });
        }
        Err(not_found)
    })?
}

/// Map / disconnect network drive dialogs.
pub fn network_drive_dialog(connect: bool, owner: isize) -> Res<()> {
    #[link(name = "mpr")]
    extern "system" {
        fn WNetConnectionDialog(hwnd: *mut core::ffi::c_void, kind: u32) -> u32;
        fn WNetDisconnectDialog(hwnd: *mut core::ffi::c_void, kind: u32) -> u32;
    }
    on_ui(move |_| unsafe {
        const RESOURCETYPE_DISK: u32 = 1;
        if connect {
            WNetConnectionDialog(owner as *mut _, RESOURCETYPE_DISK);
        } else {
            WNetDisconnectDialog(owner as *mut _, RESOURCETYPE_DISK);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lumen_shell_{tag}_{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        dunce::canonicalize(d).unwrap()
    }
    fn it(from: &Path, dest: &Path) -> FileOpItem {
        FileOpItem { from: path_str(from), dest: path_str(dest), name: None }
    }

    #[test]
    fn hdrop_layout() {
        let b = hdrop_bytes(&["C:\\a".into()]);
        assert_eq!(&b[..4], &20u32.to_le_bytes());
        assert_eq!(b[16], 1);
        assert_eq!(b.len(), 20 + 5 * 2 + 2);
    }

    #[test]
    fn copy_move_delete() {
        let d = tmp("ops");
        fs::create_dir_all(d.join("src/sub")).unwrap();
        fs::write(d.join("src/sub/f.txt"), b"x").unwrap();
        fs::create_dir(d.join("dst")).unwrap();

        let r = file_op("copy".into(), vec![it(&d.join("src"), &d.join("dst"))], false, 0).unwrap();
        assert_eq!(r.done.len(), 1, "{r:?}");
        assert!(d.join("dst/src/sub/f.txt").exists());
        assert!(r.done[0].to.ends_with("dst\\src"), "{r:?}");

        // Copy next to itself keeps both.
        let r = file_op("copy".into(), vec![it(&d.join("src"), &d)], false, 0).unwrap();
        assert_eq!(r.done.len(), 1, "{r:?}");
        assert!(Path::new(&r.done[0].to).join("sub/f.txt").exists(), "{r:?}");
        assert_ne!(r.done[0].to, path_str(&d.join("src")));

        // Move with a new name (what undo does).
        let mut m = it(&d.join("dst/src"), &d);
        m.name = Some("moved".into());
        let r = file_op("move".into(), vec![m], false, 0).unwrap();
        assert_eq!(r.done[0].to, path_str(&d.join("moved")), "{r:?}");
        let mut bad = it(&d.join("moved"), &d);
        bad.name = Some("..\\x".into());
        assert_eq!(file_op("move".into(), vec![bad], false, 0).unwrap().failed.len(), 1);

        let r = file_op("delete".into(), vec![it(&d.join("moved"), &d)], false, 0).unwrap();
        assert_eq!(r.done.len(), 1, "{r:?}");
        assert!(!d.join("moved").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn shortcut_roundtrip() {
        let d = tmp("lnk");
        fs::create_dir(d.join("target")).unwrap();
        let t = path_str(&d.join("target"));
        let made = create_shortcuts(vec![t.clone()], path_str(&d)).unwrap();
        assert!(made[0].ends_with("target - Shortcut.lnk"));
        assert_eq!(link_target(made[0].clone()).unwrap().unwrap().to_lowercase(), t.to_lowercase());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn names_and_input() {
        let n = type_names(vec!["txt".into(), "/".into()]).unwrap();
        assert!(!n[0].is_empty() && !n[1].is_empty());
        let r = resolve_input("%windir%".into(), String::new()).unwrap();
        assert!(Path::new(&r.path.unwrap()).is_dir());
        assert!(resolve_input("Q:\\nope\\nope".into(), String::new()).is_err());
    }

    #[test]
    fn details_of_a_file() {
        let d = tmp("details");
        fs::write(d.join("a.txt"), b"hello").unwrap();
        let p = path_str(&d.join("a.txt"));
        assert!(!item_details(p.clone()).unwrap().is_empty());
        let v = item_props(vec![p], vec!["System.Size".into(), "Bogus.Name".into()]).unwrap();
        assert!(!v[0][0].is_empty());
        assert!(v[0][1].is_empty());
        let _ = fs::remove_dir_all(&d);
    }

    /// Touches the real clipboard / Recycle Bin: `cargo test -- --ignored shell`.
    #[test]
    #[ignore]
    fn shell_clipboard_and_recycle() {
        let d = tmp("clip");
        let f = d.join("lumen undo test.txt");
        fs::write(&f, b"x").unwrap();
        clip_set(vec![path_str(&f)], true).unwrap();
        let c = clip_get().unwrap();
        assert!(c.cut);
        assert_eq!(c.paths, [path_str(&f)]);
        clip_set(vec![], false).unwrap();
        assert!(clip_get().unwrap().paths.is_empty());

        let r = file_op("recycle".into(), vec![it(&f, &d)], false, 0).unwrap();
        assert!(!f.exists());
        assert!(r.done[0].to.to_lowercase().contains("$recycle.bin"), "{r:?}");
        assert!(crate::recycle::list().unwrap().iter().any(|i| i.original == path_str(&f)));
        let back = crate::recycle::restore(vec![r.done[0].to.clone()]).unwrap();
        assert_eq!(back.len(), 1);
        assert!(f.exists());
        let _ = fs::remove_dir_all(&d);
    }
}
