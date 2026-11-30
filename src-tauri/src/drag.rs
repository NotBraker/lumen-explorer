//! Drag-out of real files to other applications (OLE `DoDragDrop` with a shell data object).

use serde::Deserialize;

/// Drag image: straight (non-premultiplied) RGBA pixels, top-down, base64-encoded.
#[derive(Deserialize)]
pub struct DragImage {
    width: u32,
    height: u32,
    rgba: String,
}

/// Standard base64 (with or without padding). None on invalid input.
fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => return None,
        };
        acc = (acc << 6 | v as u32) & 0xFFFF;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

/// Premultiplied BGRA from straight RGBA (what `IDragSourceHelper` expects).
fn to_pbgra(mut px: Vec<u8>) -> Vec<u8> {
    for p in px.as_chunks_mut::<4>().0 {
        let a = p[3] as u32;
        let (r, g, b) = (p[0] as u32, p[1] as u32, p[2] as u32);
        p[0] = ((b * a + 127) / 255) as u8;
        p[1] = ((g * a + 127) / 255) as u8;
        p[2] = ((r * a + 127) / 255) as u8;
    }
    px
}

/// Shell data object for `paths` (the same one Explorer drags: CF_HDROP, shell ID lists, ...).
#[cfg(windows)]
fn data_object(paths: &[std::path::PathBuf]) -> Result<windows::Win32::System::Com::IDataObject, String> {
    use windows::core::HSTRING;
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{BHID_DataObject, ILCreateFromPathW, ILFree, SHCreateShellItemArrayFromIDLists};
    unsafe {
        let mut pidls: Vec<*const ITEMIDLIST> = Vec::with_capacity(paths.len());
        let mut bad = None;
        for p in paths {
            let pidl = ILCreateFromPathW(&HSTRING::from(p.as_os_str()));
            if pidl.is_null() {
                bad = Some(p);
                break;
            }
            pidls.push(pidl);
        }
        let array = match bad {
            None => SHCreateShellItemArrayFromIDLists(&pidls).map_err(|e| e.message()),
            Some(p) => Err(format!("Cannot drag '{}'", p.display())),
        };
        for pidl in pidls {
            ILFree(Some(pidl));
        }
        array?.BindToHandler(None, &BHID_DataObject).map_err(|e| e.message())
    }
}

/// Runs a modal OS drag of `paths` (the target decides: copy, move or link, as from Explorer). Must be called on the UI (OLE STA) thread.
/// Returns immediately, without dragging, if the primary mouse button is not held:
/// `DoDragDrop` without a pressed button would sit in its modal loop and stall the UI.
#[cfg(windows)]
pub fn run(paths: &[std::path::PathBuf], image: Option<DragImage>) -> Result<(), String> {
    use windows::Win32::Foundation::{
        COLORREF, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, POINT, SIZE, S_OK,
    };
    use windows::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject, HGDIOBJ};
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::System::Ole::{
        DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize, DROPEFFECT, DROPEFFECT_COPY,
        DROPEFFECT_LINK, DROPEFFECT_MOVE,
    };
    use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
    use windows::Win32::UI::Shell::{CLSID_DragDropHelper, IDragSourceHelper, SHDRAGIMAGE};
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON};
    use windows_core::implement;

    #[implement(IDropSource)]
    struct DropSource;

    #[allow(non_snake_case)]
    impl IDropSource_Impl for DropSource_Impl {
        fn QueryContinueDrag(&self, escape: windows::core::BOOL, keys: MODIFIERKEYS_FLAGS) -> windows::core::HRESULT {
            if escape.as_bool() {
                DRAGDROP_S_CANCEL
            } else if keys & MK_LBUTTON == MODIFIERKEYS_FLAGS(0) {
                DRAGDROP_S_DROP
            } else {
                S_OK
            }
        }
        fn GiveFeedback(&self, _effect: DROPEFFECT) -> windows::core::HRESULT {
            DRAGDROP_S_USEDEFAULTCURSORS
        }
    }

    unsafe {
        // GetAsyncKeyState reports physical buttons; the primary one is the right one when swapped.
        let vk = if GetSystemMetrics(SM_SWAPBUTTON) != 0 {
            VK_RBUTTON
        } else {
            VK_LBUTTON
        };
        if (GetAsyncKeyState(vk.0 as i32) as u16) & 0x8000 == 0 {
            return Ok(());
        }
        // The UI thread already has OLE; this only balances the reference count.
        let ole = OleInitialize(None).is_ok();

        let result = (|| {
            let data = data_object(paths)?;

            if let Some(img) = image {
                let (w, h) = (img.width, img.height);
                if let Some(px) =
                    base64_decode(&img.rgba).filter(|px| w > 0 && h > 0 && px.len() == (w * h * 4) as usize)
                {
                    let px = to_pbgra(px);
                    let bmp = CreateBitmap(w as i32, h as i32, 1, 32, Some(px.as_ptr() as *const _));
                    if !bmp.is_invalid() {
                        let shown =
                            CoCreateInstance::<_, IDragSourceHelper>(&CLSID_DragDropHelper, None, CLSCTX_INPROC_SERVER)
                                .and_then(|helper| {
                                    let di = SHDRAGIMAGE {
                                        sizeDragImage: SIZE {
                                            cx: w as i32,
                                            cy: h as i32,
                                        },
                                        ptOffset: POINT { x: 0, y: 0 },
                                        hbmpDragImage: bmp,
                                        crColorKey: COLORREF(0),
                                    };
                                    helper.InitializeFromBitmap(&di, &data)
                                });
                        // On success the helper owns the bitmap.
                        if shown.is_err() {
                            let _ = DeleteObject(HGDIOBJ(bmp.0));
                        }
                    }
                }
            }

            let source: IDropSource = DropSource.into();
            let mut effect = DROPEFFECT::default();
            let _ = DoDragDrop(&data, &source, DROPEFFECT_COPY | DROPEFFECT_MOVE | DROPEFFECT_LINK, &mut effect);
            Ok(())
        })();
        if ole {
            OleUninitialize();
        }
        result
    }
}

#[cfg(not(windows))]
pub fn run(_paths: &[std::path::PathBuf], _image: Option<DragImage>) -> Result<(), String> {
    Err("Dragging files out is only supported on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs the Windows shell: `cargo test -- --ignored drag`.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn drag_data_object_has_hdrop() {
        use windows::Win32::System::Com::{DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL};
        use windows::Win32::System::Ole::{ReleaseStgMedium, CF_HDROP};
        use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

        let _com = crate::thumbs::com::init();
        let d = std::env::temp_dir().join(format!("lumen_dragtest_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("sub")).unwrap();
        let a = d.join("a b.txt");
        let b = d.join("sub").join("c.txt");
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"c").unwrap();
        // Items from different folders, like a search-results selection.
        let data = data_object(&[a.clone(), b.clone()]).unwrap();
        let fmt = FORMATETC {
            cfFormat: CF_HDROP.0,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        unsafe {
            let mut medium = data.GetData(&fmt).unwrap();
            let drop = HDROP(medium.u.hGlobal.0);
            let n = DragQueryFileW(drop, u32::MAX, None);
            let files: Vec<String> = (0..n)
                .map(|i| {
                    let mut buf = [0u16; 1024];
                    let len = DragQueryFileW(drop, i, Some(&mut buf)) as usize;
                    String::from_utf16_lossy(&buf[..len])
                })
                .collect();
            ReleaseStgMedium(&mut medium);
            assert_eq!(files, [a.to_string_lossy(), b.to_string_lossy()]);
        }
        assert!(data_object(&[d.join("missing.txt")]).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn decodes_base64() {
        assert_eq!(base64_decode("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(base64_decode("aGVsbG8").unwrap(), b"hello");
        assert_eq!(base64_decode("AAEC/w==").unwrap(), [0, 1, 2, 255]);
        assert_eq!(base64_decode("").unwrap(), b"");
        assert!(base64_decode("a b").is_none());
    }

    #[test]
    fn premultiplies() {
        assert_eq!(to_pbgra(vec![255, 128, 0, 255]), [0, 128, 255, 255]);
        assert_eq!(to_pbgra(vec![255, 255, 255, 0]), [0, 0, 0, 0]);
        assert_eq!(to_pbgra(vec![200, 100, 50, 128]), [25, 50, 100, 128]);
    }
}
