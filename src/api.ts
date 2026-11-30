// IPC contract with the Rust backend (src-tauri/src/model.rs + lib.rs).
// Every backend call goes through this file. Keep in sync with model.rs.

import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";

export interface Entry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  /** ms since epoch, 0 if unknown */
  modified: number;
  /** lowercase, no dot, "" for none/dirs */
  ext: string;
  hidden: boolean;
  created: number;
  accessed: number;
  /** Raw Windows file attributes (1 = read-only, 2 = hidden, 4 = system). */
  attrs: number;
  /** Recycle Bin only: where it was deleted from, and when. */
  original?: string;
  deleted?: number;
}

export interface DirListing {
  path: string;
  parent: string | null;
  entries: Entry[];
}

export type PlaceKind =
  | "drive" | "home" | "desktop" | "documents" | "downloads" | "pictures" | "music" | "videos";

export interface Place {
  name: string;
  path: string;
  kind: PlaceKind;
}

export interface FolderTree {
  root: string;
  /** relative to root, forward slashes */
  folders: string[];
  truncated: boolean;
}

export interface PlannedMove {
  file: string;
  /** relative folder, forward slashes, "" = root */
  to: string;
  reason: string | null;
  newFolder: boolean;
  finalName: string;
  /** New name the AI proposed (extension kept), before collision numbering. */
  rename: string | null;
}

export interface RejectedMove {
  file: string;
  to: string;
  reason: string;
}

export interface PlanPreview {
  moves: PlannedMove[];
  rejected: RejectedMove[];
  unassigned: string[];
  unchanged: string[];
}

export interface MoveRequest {
  file: string;
  to: string;
  rename?: string | null;
}

export interface OpResult {
  done: number;
  failed: { item: string; error: string }[];
}

export interface TextPreview {
  text: string;
  truncated: boolean;
  binary: boolean;
}

// ---- v2 features (thumbnails, watcher, tools) ----

export interface DirSize {
  bytes: number;
  files: number;
  dirs: number;
  /** True if the walk hit the entry cap or unreadable folders (size is a lower bound). */
  partial: boolean;
}

export interface Properties {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  /** ms since epoch, 0 if unknown */
  created: number;
  modified: number;
  accessed: number;
  readonly: boolean;
  hidden: boolean;
  system: boolean;
}

export interface DuplicateGroup {
  size: number;
  /** Hex content hash shared by every entry in the group. */
  hash: string;
  entries: Entry[];
}

export interface DuplicateReport {
  groups: DuplicateGroup[];
  /** Files examined. */
  scanned: number;
  /** Bytes that deleting all-but-one per group would free. */
  wasted: number;
  truncated: boolean;
}

export interface UsageNode {
  name: string;
  path: string;
  size: number;
  isDir: boolean;
  /** Largest children first; omitted below max depth. Small tail merged into one "(n smaller items)" node with path "". */
  children: UsageNode[];
}

export interface RenameRequest {
  path: string;
  newName: string;
}

export interface ZipEntry {
  /** Path inside the archive, forward slashes; folders end with "/". */
  name: string;
  size: number;
  compressedSize: number;
  isDir: boolean;
  /** ms since epoch, 0 if unknown */
  modified: number;
}

export interface ZipListing {
  entries: ZipEntry[];
  totalSize: number;
  truncated: boolean;
}

/** Payload of the "dir-changed" event emitted while a folder is watched. */
export interface DirChangedEvent {
  path: string;
}

// ---- Windows shell ----

export interface FileOpItem {
  from: string;
  dest?: string;
  name?: string;
}
export interface FileOpResult {
  /** Top-level items that were processed; `to` is where each one ended up. */
  done: { from: string; to: string }[];
  failed: { item: string; error: string }[];
  aborted: boolean;
}
export interface ClipFiles {
  paths: string[];
  cut: boolean;
}
export interface AppHandler {
  name: string;
  id: string;
}
export interface DetailProp {
  label: string;
  value: string;
}
export interface HomeItem {
  entry: Entry;
  pinned: boolean;
}
export interface Resolved {
  path: string | null;
  file: string | null;
  launched: boolean;
}
export interface RecycledItem {
  entry: Entry;
  original: string;
  deleted: number;
}
export interface DriveInfo {
  path: string;
  kind: string;
  fs: string;
  total: number;
  free: number;
}
export interface SystemLook {
  build: number;
  accentDark: string;
  accentLight: string;
}
export interface NewTemplate {
  ext: string;
  name: string;
}

/** Changes daily, so icons follow a new default app without an endless cache. */
const ICON_V = Math.floor(Date.now() / 86_400_000);

export const api = {
  listDir: (path: string, showHidden: boolean, showSystem = false) =>
    invoke<DirListing>("list_dir", { path, showHidden, showSystem }),
  listPlaces: () => invoke<Place[]>("list_places"),
  folderTree: (root: string, maxDepth = 6, maxFolders = 1500) =>
    invoke<FolderTree>("folder_tree", { root, maxDepth, maxFolders }),
  validatePlan: (root: string, files: string[], raw: string) =>
    invoke<PlanPreview>("validate_plan", { root, files, raw }),
  applyPlan: (root: string, moves: MoveRequest[]) =>
    invoke<OpResult>("apply_plan", { root, moves }),
  undoLast: () => invoke<OpResult>("undo_last"),
  createFolder: (parent: string, name: string) =>
    invoke<string>("create_folder", { parent, name }),
  renameEntry: (path: string, newName: string) =>
    invoke<string>("rename_entry", { path, newName }),
  deleteToTrash: (paths: string[]) => invoke<OpResult>("delete_to_trash", { paths }),
  readTextPreview: (path: string, maxBytes = 256 * 1024) =>
    invoke<TextPreview>("read_text_preview", { path, maxBytes }),
  /** `exts` narrows to those extensions (files only), `dirsOnly` to folders; empty query = any name. */
  searchNames: (root: string, query: string, exts: string[] = [], dirsOnly = false, maxResults = 2000) =>
    invoke<Entry[]>("search_names", { root, query, exts, dirsOnly, maxResults }),

  /** Open with the OS default app (also the fallback for unplayable media). */
  openExternal: (path: string) => openPath(path),
  reveal: (path: string) => revealItemInDir(path),
  /** Streaming URL for <video>/<audio>/<img>; never load file bytes over IPC. */
  mediaUrl: (path: string) => convertFileSrc(path),

  // ---- v2 ----
  /**
   * Windows shell thumbnail (PNG, disk-cached) for any file or folder. `size` in px (32-512).
   * 404 = no thumbnail; 503 = worker queue full (retry later). Pass `modified` so edits bust the browser cache.
   */
  thumbUrl: (path: string, size = 256, modified = 0) =>
    `${convertFileSrc(path, "thumb")}?s=${size}${modified ? `&m=${modified}` : ""}`,
  /** Watch one folder (non-recursive); replaces the previous watch. Emits "dir-changed" (debounced). */
  watchDir: (path: string) => invoke<void>("watch_dir", { path }),
  unwatchDir: () => invoke<void>("unwatch_dir"),
  dirSize: (path: string) => invoke<DirSize>("dir_size", { path }),
  properties: (path: string) => invoke<Properties>("properties", { path }),
  findDuplicates: (root: string, minSize = 1024) =>
    invoke<DuplicateReport>("find_duplicates", { root, minSize }),
  diskUsage: (root: string, maxDepth = 3, maxChildren = 40) =>
    invoke<UsageNode>("disk_usage", { root, maxDepth, maxChildren }),
  /** Renames in place (same folder), journaled: `undoLast` reverts the batch. */
  batchRename: (items: RenameRequest[]) => invoke<OpResult>("batch_rename", { items }),
  listZip: (path: string, maxEntries = 20000) => invoke<ZipListing>("list_zip", { path, maxEntries }),
  openTerminal: (path: string) => invoke<void>("open_terminal", { path }),
  openInVscode: (path: string) => invoke<void>("open_in_vscode", { path }),

  // ---- Windows shell ----
  /** Icon of a shell name ("C:\\x", "::{guid}", "ext:txt", "dir:") at exactly `size` px. */
  iconUrl: (name: string, size: number) => `${convertFileSrc(name, "thumb")}?s=${size}&i=1&v=${ICON_V}`,
  /** Classic Windows menu at physical screen coordinates. Resolves with the chosen verb ("" = none). */
  contextMenu: (paths: string[], dir: string, x: number, y: number, extended: boolean) =>
    invoke<string>("context_menu", { paths, dir, x: Math.round(x), y: Math.round(y), extended }),
  invokeVerb: (paths: string[], verb: string) => invoke<void>("invoke_verb", { paths, verb }),
  /** Copy / move / recycle / delete with the system progress and conflict dialogs. */
  fileOp: (kind: "copy" | "move" | "recycle" | "delete", items: FileOpItem[], confirm = false) =>
    invoke<FileOpResult>("file_op", { kind, items, confirm }),
  clipSet: (paths: string[], cut: boolean) => invoke<void>("clip_set", { paths, cut }),
  clipGet: () => invoke<ClipFiles>("clip_get"),
  openWithList: (path: string) => invoke<AppHandler[]>("open_with_list", { path }),
  openWith: (paths: string[], id: string) => invoke<void>("open_with", { paths, id }),
  openWithDialog: (path: string) => invoke<void>("open_with_dialog", { path }),
  showProperties: (paths: string[]) => invoke<void>("show_properties", { paths }),
  typeNames: (exts: string[]) => invoke<string[]>("type_names", { exts }),
  itemDetails: (path: string) => invoke<DetailProp[]>("item_details", { path }),
  itemProps: (paths: string[], names: string[]) => invoke<string[][]>("item_props", { paths, names }),
  homeItems: () => invoke<HomeItem[]>("home_items"),
  unpinHome: (path: string) => invoke<void>("unpin_home", { path }),
  shellList: (name: string) => invoke<Entry[]>("shell_list", { name }),
  createShortcuts: (targets: string[], dest: string) => invoke<string[]>("create_shortcuts", { targets, dest }),
  linkTarget: (path: string) => invoke<string | null>("link_target", { path }),
  resolveInput: (text: string, cwd: string) => invoke<Resolved>("resolve_input", { text, cwd }),
  networkDriveDialog: (connect: boolean) => invoke<void>("network_drive_dialog", { connect }),
  recycleList: () => invoke<RecycledItem[]>("recycle_list"),
  recycleRestore: (paths: string[]) => invoke<string[]>("recycle_restore", { paths }),
  recycleEmpty: () => invoke<void>("recycle_empty"),
  drives: () => invoke<DriveInfo[]>("drives"),
  systemLook: () => invoke<SystemLook>("system_look"),
  newTemplates: () => invoke<NewTemplate[]>("new_templates"),
  createFile: (parent: string, name: string) => invoke<string>("create_file", { parent, name }),
  shortcutWizard: (dir: string) => invoke<void>("shortcut_wizard", { dir }),
  compress: (paths: string[], dest: string) => invoke<string>("compress", { paths, dest }),
  extract: (path: string) => invoke<string>("extract", { path }),
  newWindow: (path: string) => invoke<void>("new_window", { path }),
  startupPath: () => invoke<string | null>("startup_path"),
};
