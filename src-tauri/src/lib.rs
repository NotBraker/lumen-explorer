mod model;

use model::*;

type CmdResult<T> = Result<T, String>;

mod archive;
mod drag;
mod fs_ops;
mod memory;
mod places;
mod plan;
mod recycle;
mod shell;
mod theme;
mod thumbs;
mod tools;
mod watch;

use tauri::Manager;

/// Runs blocking filesystem work off the async runtime threads.
async fn blocking<T, F>(f: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CmdResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Background task failed: {e}"))?
}

fn journal_dir(app: &tauri::AppHandle) -> CmdResult<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("journal"))
        .map_err(|e| format!("Cannot locate app data folder: {e}"))
}

#[tauri::command]
async fn list_dir(path: String, show_hidden: bool, show_system: bool) -> CmdResult<DirListing> {
    blocking(move || fs_ops::list_dir(&path, show_hidden, show_system)).await
}

#[tauri::command]
async fn list_places() -> CmdResult<Vec<Place>> {
    blocking(|| Ok(places::list_places())).await
}

#[tauri::command]
async fn folder_tree(root: String, max_depth: u32, max_folders: u32) -> CmdResult<FolderTree> {
    blocking(move || fs_ops::folder_tree(&root, max_depth, max_folders)).await
}

/// `files`: names of the selected items (direct children of `root`).
/// `raw`: whatever the user pasted back from the AI.
#[tauri::command]
async fn validate_plan(root: String, files: Vec<String>, raw: String) -> CmdResult<PlanPreview> {
    blocking(move || {
        let root = fs_ops::normalize(&root)?;
        if !root.is_dir() {
            return Err(format!("Not a folder: {}", root.display()));
        }
        let items = plan::parse_plan(&raw)?;
        let mut snap = plan::DiskSnapshot::new(root);
        Ok(plan::build_plan(&mut snap, &files, items))
    })
    .await
}

#[tauri::command]
async fn apply_plan(app: tauri::AppHandle, root: String, moves: Vec<MoveRequest>) -> CmdResult<OpResult> {
    let jdir = journal_dir(&app)?;
    blocking(move || {
        let root = fs_ops::normalize(&root)?;
        let moves = moves.into_iter().map(|m| (m.file, m.to, m.rename)).collect();
        plan::apply_moves(&root, moves, &jdir)
    })
    .await
}

/// Reverts the most recent applied plan. Returns done=0 if there is nothing to undo.
#[tauri::command]
async fn undo_last(app: tauri::AppHandle) -> CmdResult<OpResult> {
    let jdir = journal_dir(&app)?;
    blocking(move || plan::undo_last(&jdir)).await
}

#[tauri::command]
async fn create_folder(parent: String, name: String) -> CmdResult<String> {
    blocking(move || fs_ops::create_folder(&parent, &name)).await
}

#[tauri::command]
async fn rename_entry(path: String, new_name: String) -> CmdResult<String> {
    blocking(move || fs_ops::rename_entry(&path, &new_name)).await
}

#[tauri::command]
async fn delete_to_trash(paths: Vec<String>) -> CmdResult<OpResult> {
    blocking(move || Ok(fs_ops::delete_to_trash(&paths))).await
}

#[tauri::command]
async fn read_text_preview(path: String, max_bytes: u32) -> CmdResult<TextPreview> {
    blocking(move || fs_ops::read_text_preview(&path, max_bytes)).await
}

/// Recursive case-insensitive name search under `root`, optionally narrowed to
/// extensions (`exts`, files only) or folders (`dirs_only`).
#[tauri::command]
async fn search_names(
    root: String,
    query: String,
    exts: Vec<String>,
    dirs_only: bool,
    max_results: u32,
) -> CmdResult<Vec<Entry>> {
    blocking(move || fs_ops::search_names(&root, &query, &exts, dirs_only, max_results)).await
}

// ---- v2 ----

/// Watches one folder (non-recursive), replacing any previous watch.
/// Emits "dir-changed" `{ path }` at most once per ~300 ms burst.
#[tauri::command]
async fn watch_dir(app: tauri::AppHandle, path: String) -> CmdResult<()> {
    blocking(move || {
        let state = app.state::<watch::WatchState>();
        watch::watch_dir(app.clone(), &state, &path)
    })
    .await
}

#[tauri::command]
async fn unwatch_dir(app: tauri::AppHandle) -> CmdResult<()> {
    blocking(move || watch::unwatch_dir(&app.state::<watch::WatchState>())).await
}

#[tauri::command]
async fn dir_size(path: String) -> CmdResult<DirSize> {
    blocking(move || tools::dir_size(&path)).await
}

#[tauri::command]
async fn properties(path: String) -> CmdResult<Properties> {
    blocking(move || tools::properties(&path)).await
}

#[tauri::command]
async fn find_duplicates(root: String, min_size: u64) -> CmdResult<DuplicateReport> {
    blocking(move || tools::find_duplicates(&root, min_size)).await
}

#[tauri::command]
async fn disk_usage(root: String, max_depth: u32, max_children: u32) -> CmdResult<UsageNode> {
    blocking(move || tools::disk_usage(&root, max_depth, max_children)).await
}

/// Renames in place; journaled so `undo_last` reverts the whole batch.
#[tauri::command]
async fn batch_rename(app: tauri::AppHandle, items: Vec<RenameRequest>) -> CmdResult<OpResult> {
    let jdir = journal_dir(&app)?;
    blocking(move || tools::batch_rename(items, &jdir)).await
}

#[tauri::command]
async fn list_zip(path: String, max_entries: u32) -> CmdResult<ZipListing> {
    blocking(move || tools::list_zip(&path, max_entries)).await
}

#[tauri::command]
async fn open_terminal(path: String) -> CmdResult<()> {
    blocking(move || tools::open_terminal(&path)).await
}

#[tauri::command]
async fn open_in_vscode(path: String) -> CmdResult<()> {
    blocking(move || tools::open_in_vscode(&path)).await
}

/// OS drag of real files to other apps (copy). Resolves when the drag ends; does nothing
/// unless the primary mouse button is held when it reaches the UI thread.
#[tauri::command]
async fn start_drag(app: tauri::AppHandle, paths: Vec<String>, image: Option<drag::DragImage>) -> CmdResult<()> {
    blocking(move || {
        // Canonical paths, links resolved (what the previous drag plugin handed to the shell).
        let paths = paths.iter().map(|p| fs_ops::normalize(p)).collect::<Result<Vec<_>, _>>()?;
        if paths.is_empty() {
            return Ok(());
        }
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(drag::run(&paths, image));
        })
        .map_err(|e| format!("Couldn't start the drag: {e}"))?;
        rx.recv().map_err(|_| "The drag was interrupted".to_string())?
    })
    .await
}

// ---- Windows shell ----

/// Owner window for shell dialogs.
fn hwnd(w: &tauri::WebviewWindow) -> isize {
    w.hwnd().map(|h| h.0 as isize).unwrap_or(0)
}

/// Classic Windows context menu at physical screen coordinates; resolves with the chosen verb.
#[tauri::command]
async fn context_menu(window: tauri::WebviewWindow, paths: Vec<String>, dir: String, x: i32, y: i32, extended: bool) -> CmdResult<String> {
    let owner = hwnd(&window);
    blocking(move || shell::context_menu(paths, dir, x, y, extended, owner)).await
}

#[tauri::command]
async fn invoke_verb(window: tauri::WebviewWindow, paths: Vec<String>, verb: String) -> CmdResult<()> {
    let owner = hwnd(&window);
    blocking(move || shell::invoke_verb(paths, verb, owner)).await
}

/// Copy / move / recycle / delete with the system progress and conflict dialogs.
#[tauri::command]
async fn file_op(window: tauri::WebviewWindow, kind: String, items: Vec<shell::FileOpItem>, confirm: bool) -> CmdResult<shell::FileOpResult> {
    let owner = hwnd(&window);
    blocking(move || shell::file_op(kind, items, confirm, owner)).await
}

#[tauri::command]
async fn clip_set(paths: Vec<String>, cut: bool) -> CmdResult<()> {
    blocking(move || shell::clip_set(paths, cut)).await
}

#[tauri::command]
async fn clip_get() -> CmdResult<shell::ClipFiles> {
    blocking(shell::clip_get).await
}

#[tauri::command]
async fn open_with_list(path: String) -> CmdResult<Vec<shell::AppHandler>> {
    blocking(move || shell::open_with_list(path)).await
}

#[tauri::command]
async fn open_with(paths: Vec<String>, id: String) -> CmdResult<()> {
    blocking(move || shell::open_with(paths, id)).await
}

#[tauri::command]
async fn open_with_dialog(window: tauri::WebviewWindow, path: String) -> CmdResult<()> {
    let owner = hwnd(&window);
    blocking(move || shell::open_with_dialog(path, owner)).await
}

#[tauri::command]
async fn show_properties(window: tauri::WebviewWindow, paths: Vec<String>) -> CmdResult<()> {
    let owner = hwnd(&window);
    blocking(move || shell::show_properties(paths, owner)).await
}

#[tauri::command]
async fn type_names(exts: Vec<String>) -> CmdResult<Vec<String>> {
    blocking(move || shell::type_names(exts)).await
}

#[tauri::command]
async fn item_details(path: String) -> CmdResult<Vec<shell::DetailProp>> {
    blocking(move || shell::item_details(path)).await
}

#[tauri::command]
async fn item_props(paths: Vec<String>, names: Vec<String>) -> CmdResult<Vec<Vec<String>>> {
    blocking(move || shell::item_props(paths, names)).await
}

#[tauri::command]
async fn home_items() -> CmdResult<Vec<shell::HomeItem>> {
    blocking(shell::home_items).await
}

#[tauri::command]
async fn unpin_home(window: tauri::WebviewWindow, path: String) -> CmdResult<()> {
    let owner = hwnd(&window);
    blocking(move || shell::unpin_home(path, owner)).await
}

#[tauri::command]
async fn shell_list(name: String) -> CmdResult<Vec<Entry>> {
    blocking(move || shell::shell_list(name)).await
}

#[tauri::command]
async fn create_shortcuts(targets: Vec<String>, dest: String) -> CmdResult<Vec<String>> {
    blocking(move || shell::create_shortcuts(targets, dest)).await
}

#[tauri::command]
async fn link_target(path: String) -> CmdResult<Option<String>> {
    blocking(move || shell::link_target(path)).await
}

/// Address-bar text: paths, %VARS%, shell: names, URLs and commands.
#[tauri::command]
async fn resolve_input(text: String, cwd: String) -> CmdResult<shell::Resolved> {
    blocking(move || shell::resolve_input(text, cwd)).await
}

#[tauri::command]
async fn network_drive_dialog(window: tauri::WebviewWindow, connect: bool) -> CmdResult<()> {
    let owner = hwnd(&window);
    blocking(move || shell::network_drive_dialog(connect, owner)).await
}

#[tauri::command]
async fn recycle_list() -> CmdResult<Vec<recycle::RecycledItem>> {
    blocking(recycle::list).await
}

#[tauri::command]
async fn recycle_restore(paths: Vec<String>) -> CmdResult<Vec<String>> {
    blocking(move || recycle::restore(paths)).await
}

#[tauri::command]
async fn recycle_empty(window: tauri::WebviewWindow) -> CmdResult<()> {
    let owner = hwnd(&window);
    blocking(move || shell::empty_recycle_bin(owner)).await
}

#[tauri::command]
async fn drives() -> CmdResult<Vec<theme::DriveInfo>> {
    blocking(|| Ok(theme::drives())).await
}

#[tauri::command]
async fn system_look() -> CmdResult<theme::SystemLook> {
    blocking(|| Ok(theme::system_look())).await
}

#[tauri::command]
async fn new_templates() -> CmdResult<Vec<theme::NewTemplate>> {
    blocking(theme::new_templates).await
}

#[tauri::command]
async fn create_file(parent: String, name: String) -> CmdResult<String> {
    blocking(move || theme::create_file(&parent, &name)).await
}

#[tauri::command]
async fn shortcut_wizard(dir: String) -> CmdResult<()> {
    blocking(move || theme::shortcut_wizard(&dir)).await
}

#[tauri::command]
async fn compress(paths: Vec<String>, dest: String) -> CmdResult<String> {
    blocking(move || archive::compress(&paths, &dest)).await
}

#[tauri::command]
async fn extract(path: String) -> CmdResult<String> {
    blocking(move || archive::extract(&path)).await
}

/// Opens another app window (its own process; it doesn't touch the saved tabs).
#[tauri::command]
async fn new_window(path: String) -> CmdResult<()> {
    blocking(move || {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        std::process::Command::new(exe).arg(path).spawn().map(|_| ()).map_err(|e| e.to_string())
    })
    .await
}

/// Folder passed on the command line, if any.
#[tauri::command]
fn startup_path() -> Option<String> {
    std::env::args().nth(1).filter(|a| !a.starts_with("--"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(watch::WatchState::default())
        .setup(|app| {
            memory::install(app);
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("thumb", thumbs::handle)
        .invoke_handler(tauri::generate_handler![
            list_dir,
            list_places,
            folder_tree,
            validate_plan,
            apply_plan,
            undo_last,
            create_folder,
            rename_entry,
            delete_to_trash,
            read_text_preview,
            search_names,
            watch_dir,
            unwatch_dir,
            dir_size,
            properties,
            find_duplicates,
            disk_usage,
            batch_rename,
            list_zip,
            open_terminal,
            open_in_vscode,
            start_drag,
            context_menu,
            invoke_verb,
            file_op,
            clip_set,
            clip_get,
            open_with_list,
            open_with,
            open_with_dialog,
            show_properties,
            type_names,
            item_details,
            item_props,
            home_items,
            unpin_home,
            shell_list,
            create_shortcuts,
            link_target,
            resolve_input,
            network_drive_dialog,
            recycle_list,
            recycle_restore,
            recycle_empty,
            drives,
            system_look,
            new_templates,
            create_file,
            shortcut_wizard,
            compress,
            extract,
            new_window,
            startup_path,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
