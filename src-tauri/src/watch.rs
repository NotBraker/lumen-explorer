//! Single-folder watcher with debounced "dir-changed" events (`ReadDirectoryChangesW`).

use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Emitter};

use crate::fs_ops::{normalize_dir, path_str};
use crate::model::DirChangedEvent;

const QUIET: Duration = Duration::from_millis(300);
/// Upper bound for one burst so continuous activity still refreshes periodically.
const MAX_BURST: Duration = Duration::from_millis(1500);

/// The one active watcher. Dropping it stops its thread (no event is emitted afterwards).
#[derive(Default)]
pub struct WatchState(Mutex<Option<imp::Watcher>>);

pub fn watch_dir(app: AppHandle, state: &WatchState, path: &str) -> Result<(), String> {
    // Stop the previous watch first, so a failure below doesn't leave it emitting.
    unwatch_dir(state)?;
    let dir = normalize_dir(path)?;
    let shown = path_str(&dir);
    let event = DirChangedEvent { path: shown.clone() };
    let watcher = imp::Watcher::start(&dir, &shown, move || {
        let _ = app.emit("dir-changed", event.clone());
    })?;
    let mut guard = state.0.lock().map_err(|_| "Watcher state is unavailable".to_string())?;
    *guard = Some(watcher); // drops (and stops) the previous watcher
    Ok(())
}

pub fn unwatch_dir(state: &WatchState) -> Result<(), String> {
    let old = state
        .0
        .lock()
        .map_err(|_| "Watcher state is unavailable".to_string())?
        .take();
    drop(old);
    Ok(())
}

#[cfg(windows)]
mod imp {
    use std::path::Path;
    use std::thread::JoinHandle;
    use std::time::Instant;

    use windows::core::HSTRING;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadDirectoryChangesW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED, FILE_LIST_DIRECTORY,
        FILE_NOTIFY_CHANGE, FILE_NOTIFY_CHANGE_ATTRIBUTES, FILE_NOTIFY_CHANGE_CREATION, FILE_NOTIFY_CHANGE_DIR_NAME,
        FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SECURITY,
        FILE_NOTIFY_CHANGE_SIZE, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Threading::{CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjects, INFINITE};
    use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

    use super::{MAX_BURST, QUIET};

    const FILTER: FILE_NOTIFY_CHANGE = FILE_NOTIFY_CHANGE(
        FILE_NOTIFY_CHANGE_FILE_NAME.0
            | FILE_NOTIFY_CHANGE_DIR_NAME.0
            | FILE_NOTIFY_CHANGE_ATTRIBUTES.0
            | FILE_NOTIFY_CHANGE_SIZE.0
            | FILE_NOTIFY_CHANGE_LAST_WRITE.0
            | FILE_NOTIFY_CHANGE_CREATION.0
            | FILE_NOTIFY_CHANGE_SECURITY.0,
    );

    /// Owned kernel handle.
    struct Handle(HANDLE);
    // SAFETY: kernel handles may be used and closed from any thread.
    unsafe impl Send for Handle {}
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    /// Directory handle plus the (heap-pinned) overlapped read state.
    struct Io {
        dir: Handle,
        done: Handle,
        ov: OVERLAPPED,
        /// DWORD-aligned, as ReadDirectoryChangesW requires. Contents are never parsed:
        /// any notification (or an overflow) just means "something changed".
        buf: [u32; 1024],
    }
    // SAFETY: OVERLAPPED only holds the event handle and plain integers.
    unsafe impl Send for Io {}

    impl Io {
        fn arm(&mut self) -> windows::core::Result<()> {
            self.ov = OVERLAPPED {
                hEvent: self.done.0,
                ..Default::default()
            };
            unsafe {
                ResetEvent(self.done.0)?;
                ReadDirectoryChangesW(
                    self.dir.0,
                    self.buf.as_mut_ptr().cast(),
                    std::mem::size_of_val(&self.buf) as u32,
                    false,
                    FILTER,
                    None,
                    Some(&mut self.ov),
                    None,
                )
            }
        }
    }

    impl Drop for Io {
        fn drop(&mut self) {
            // Make sure the kernel no longer writes into `ov`/`buf` before they are freed.
            unsafe {
                if CancelIoEx(self.dir.0, Some(&self.ov)).is_ok() {
                    let mut n = 0;
                    let _ = GetOverlappedResult(self.dir.0, &self.ov, &mut n, true);
                }
            }
        }
    }

    pub struct Watcher {
        stop: Handle,
        thread: Option<JoinHandle<()>>,
    }

    impl Drop for Watcher {
        fn drop(&mut self) {
            unsafe {
                let _ = SetEvent(self.stop.0);
            }
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    impl Watcher {
        pub fn start(dir: &Path, shown: &str, emit: impl Fn() + Send + 'static) -> Result<Watcher, String> {
            let fail = |e: windows::core::Error| format!("Cannot watch '{shown}': {}", e.message());
            let io = unsafe {
                let dir = CreateFileW(
                    &HSTRING::from(dir.as_os_str()),
                    FILE_LIST_DIRECTORY.0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    None,
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                    None,
                )
                .map_err(fail)?;
                let dir = Handle(dir);
                let done = Handle(CreateEventW(None, true, false, None).map_err(fail)?);
                Box::new(Io {
                    dir,
                    done,
                    ov: OVERLAPPED::default(),
                    buf: [0; 1024],
                })
            };
            let stop = Handle(unsafe { CreateEventW(None, true, false, None) }.map_err(fail)?);
            let stop_raw = Handle(stop.0);
            let (tx, rx) = std::sync::mpsc::channel();
            let thread = std::thread::Builder::new()
                .name("dir-watch".into())
                .spawn(move || {
                    // `stop_raw` borrows the Watcher's handle, which outlives this thread (joined on drop).
                    let stop = std::mem::ManuallyDrop::new(stop_raw);
                    let mut io = io;
                    // Every read is issued from this thread: Windows cancels pending I/O when the
                    // issuing thread exits, and callers run on short-lived pool threads.
                    let armed = io.arm();
                    let ok = armed.is_ok();
                    let _ = tx.send(armed);
                    if ok {
                        run(io, stop.0, emit)
                    }
                })
                .map_err(|e| format!("Cannot watch folder: {e}"))?;
            match rx.recv() {
                Ok(Ok(())) => Ok(Watcher {
                    stop,
                    thread: Some(thread),
                }),
                Ok(Err(e)) => {
                    let _ = thread.join();
                    Err(fail(e))
                }
                Err(_) => {
                    let _ = thread.join();
                    Err("Cannot watch folder".into())
                }
            }
        }
    }

    /// Each burst: the first change starts it, then it ends after QUIET without changes
    /// (or at the first change after MAX_BURST) with one `emit`.
    fn run(mut io: Box<Io>, stop: HANDLE, emit: impl Fn()) {
        let handles = [io.done.0, stop];
        let mut burst: Option<(Instant, Instant)> = None; // (start, last change)
        loop {
            let timeout = match burst {
                None => INFINITE,
                Some((_, last)) => QUIET.saturating_sub(last.elapsed()).as_millis() as u32,
            };
            let r = unsafe { WaitForMultipleObjects(&handles, false, timeout) };
            if r == WAIT_OBJECT_0 {
                let mut n = 0;
                let ok = unsafe { GetOverlappedResult(io.dir.0, &io.ov, &mut n, false) }.is_ok();
                // n == 0: the change buffer overflowed, which still means "changed".
                let now = Instant::now();
                burst = match burst {
                    Some((start, _)) if start.elapsed() >= MAX_BURST => {
                        emit();
                        None
                    }
                    Some((start, _)) => Some((start, now)),
                    None => Some((now, now)),
                };
                if !ok || io.arm().is_err() {
                    // The folder is gone or unreadable: flush the pending burst, then stop.
                    if burst.is_some() {
                        emit();
                    }
                    return;
                }
            } else if r == WAIT_TIMEOUT {
                if burst.take().is_some() {
                    emit();
                }
            } else {
                return; // stop requested (or wait failed)
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub struct Watcher;
    impl Watcher {
        pub fn start(_: &std::path::Path, _: &str, _: impl Fn() + Send + 'static) -> Result<Watcher, String> {
            Err("Watching folders is only supported on Windows".into())
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::imp::Watcher;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    #[test]
    fn debounces_and_stops() {
        let d = std::env::temp_dir().join(format!("lumen_watch_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let h = hits.clone();
        // Started from a thread that exits right away, like the async runtime's pool threads.
        let dir = d.clone();
        let w = std::thread::spawn(move || {
            Watcher::start(&dir, "x", move || {
                h.fetch_add(1, Ordering::SeqCst);
            })
            .unwrap()
        })
        .join()
        .unwrap();
        std::thread::sleep(Duration::from_millis(100));
        for i in 0..5 {
            std::fs::write(d.join(format!("{i}.txt")), b"x").unwrap();
        }
        std::thread::sleep(Duration::from_millis(900));
        assert_eq!(hits.load(Ordering::SeqCst), 1, "one burst -> one event");
        drop(w);
        std::fs::write(d.join("after.txt"), b"x").unwrap();
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(hits.load(Ordering::SeqCst), 1, "no events after stop");
        assert!(Watcher::start(&d.join("missing"), "x", || {}).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
