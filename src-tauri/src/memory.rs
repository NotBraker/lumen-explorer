//! Asks WebView2 to trim its memory while the window is minimized and restores
//! the normal level when it comes back.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{Manager, Runtime, WindowEvent};

pub fn install<R: Runtime>(app: &tauri::App<R>) {
    let Some(win) = app.get_webview_window("main") else { return };
    let low = Arc::new(AtomicBool::new(false));
    let w = win.clone();
    win.on_window_event(move |e| {
        if matches!(e, WindowEvent::Resized(_) | WindowEvent::Focused(_)) {
            let want = w.is_minimized().unwrap_or(false);
            if low.swap(want, Ordering::Relaxed) != want {
                set_low(&w, want);
            }
        }
    });
}

#[cfg(windows)]
fn set_low<R: Runtime>(w: &tauri::WebviewWindow<R>, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;
    let _ = w.with_webview(move |pw| unsafe {
        let Ok(core) = pw.controller().CoreWebView2() else { return };
        if let Ok(c) = core.cast::<ICoreWebView2_19>() {
            let level = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
            let _ = c.SetMemoryUsageTargetLevel(level);
        }
    });
}

#[cfg(not(windows))]
fn set_low<R: Runtime>(_w: &tauri::WebviewWindow<R>, _low: bool) {}
