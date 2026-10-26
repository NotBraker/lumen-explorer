//! Single-folder watcher with debounced "dir-changed" events.

use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

use crate::fs_ops::{normalize_dir, path_str};
use crate::model::DirChangedEvent;

const QUIET: Duration = Duration::from_millis(300);
/// Upper bound for one burst so continuous activity still refreshes periodically.
const MAX_BURST: Duration = Duration::from_millis(1500);

/// The one active watcher. Dropping it closes the channel, which ends its debounce thread.
#[derive(Default)]
pub struct WatchState(Mutex<Option<RecommendedWatcher>>);

pub fn watch_dir(app: AppHandle, state: &WatchState, path: &str) -> Result<(), String> {
    // Stop the previous watch first, so a failure below doesn't leave it emitting.
    unwatch_dir(state)?;
    let dir = normalize_dir(path)?;
    let shown = path_str(&dir);
    let (tx, rx) = mpsc::channel::<()>();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(ev) = res {
            if !matches!(ev.kind, EventKind::Access(_)) {
                let _ = tx.send(());
            }
        }
    })
    .map_err(|e| format!("Cannot watch folder: {e}"))?;
    watcher
        .watch(&dir, RecursiveMode::NonRecursive)
        .map_err(|e| format!("Cannot watch '{shown}': {e}"))?;

    std::thread::Builder::new()
        .name("dir-watch".into())
        .spawn(move || {
            // Each burst: wait for the first event, then until QUIET passes without events.
            while rx.recv().is_ok() {
                let start = Instant::now();
                loop {
                    match rx.recv_timeout(QUIET) {
                        Ok(()) if start.elapsed() < MAX_BURST => continue,
                        Ok(()) | Err(mpsc::RecvTimeoutError::Timeout) => break,
                        Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    }
                }
                let _ = app.emit("dir-changed", DirChangedEvent { path: shown.clone() });
            }
        })
        .map_err(|e| format!("Cannot watch folder: {e}"))?;

    let mut guard = state.0.lock().map_err(|_| "Watcher state is unavailable".to_string())?;
    *guard = Some(watcher); // drops (and stops) the previous watcher
    Ok(())
}

pub fn unwatch_dir(state: &WatchState) -> Result<(), String> {
    let old = state.0.lock().map_err(|_| "Watcher state is unavailable".to_string())?.take();
    drop(old);
    Ok(())
}
