mod model;

use model::*;

type CmdResult<T> = Result<T, String>;

mod fs_ops;
mod places;
mod plan;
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
async fn list_dir(path: String, show_hidden: bool) -> CmdResult<DirListing> {
    blocking(move || fs_ops::list_dir(&path, show_hidden)).await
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
async fn copy_entries(paths: Vec<String>, dest_dir: String) -> CmdResult<OpResult> {
    blocking(move || fs_ops::copy_entries(&paths, &dest_dir)).await
}

#[tauri::command]
async fn move_entries(paths: Vec<String>, dest_dir: String) -> CmdResult<OpResult> {
    blocking(move || fs_ops::move_entries(&paths, &dest_dir)).await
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_drag::init())
        .manage(watch::WatchState::default())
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
            copy_entries,
            move_entries,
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
