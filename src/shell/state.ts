// Tab + settings state. Tabs only hold light data (paths, names); the active tab's listing
// lives in the controller and is released when the tab is deactivated.

import type { GroupBy, SortKey } from "./sort";
import { ICON_STEPS, type ColId, type ViewMode } from "./views";
import { load, save } from "./store";

export interface SearchState {
  query: string;
  root: string;
}

export interface Tab {
  id: number;
  path: string;
  back: string[];
  fwd: string[];
  /** Selected keys: names in a folder, full paths in search results. */
  selection: Set<string>;
  focus: string | null;
  anchor: string | null;
  scrollTop: number;
  sortKey: SortKey;
  sortAsc: boolean;
  groupBy: GroupBy;
  groupDesc: boolean;
  filter: string;
  /** Column filters: grouping -> allowed labels. */
  colFilter: Map<GroupBy, Set<string>>;
  collapsed: Set<string>;
  search: SearchState | null;
}

export interface PersistedTab {
  path: string;
  sortKey?: SortKey;
  sortAsc?: boolean;
  groupBy?: GroupBy;
}

let nextId = 1;
const HISTORY_MAX = 50;

export function makeTab(path: string, from?: Partial<PersistedTab>): Tab {
  return {
    id: nextId++,
    path,
    back: [],
    fwd: [],
    selection: new Set(),
    focus: null,
    anchor: null,
    scrollTop: 0,
    sortKey: from?.sortKey ?? "name",
    sortAsc: from?.sortAsc ?? true,
    groupBy: from?.groupBy ?? "none",
    groupDesc: false,
    filter: "",
    colFilter: new Map(),
    collapsed: new Set(),
    search: null,
  };
}

export function pushHistory(stack: string[], path: string): void {
  if (stack[stack.length - 1] === path) return;
  stack.push(path);
  if (stack.length > HISTORY_MAX) stack.splice(0, stack.length - HISTORY_MAX);
}

export function saveTabs(tabs: Tab[], active: Tab): void {
  save("tabs", {
    active: Math.max(0, tabs.indexOf(active)),
    tabs: tabs.map<PersistedTab>((t) => ({ path: t.path, sortKey: t.sortKey, sortAsc: t.sortAsc, groupBy: t.groupBy })),
  });
}

export function loadTabs(): { active: number; tabs: PersistedTab[] } {
  const v = load<{ active?: number; tabs?: PersistedTab[] }>("tabs", {});
  const tabs = Array.isArray(v.tabs) ? v.tabs.filter((t) => t && typeof t.path === "string" && t.path) : [];
  return { active: typeof v.active === "number" ? v.active : 0, tabs };
}

export interface Settings {
  /** Settings schema version (migrations in loadSettings). */
  v: number;
  view: ViewMode;
  /** Icon size of the "icons" view (one of ICON_STEPS). */
  iconPx: number;
  thumbs: boolean;
  /** Lazily compute folder sizes for visible folders. */
  folderSizes: boolean;
  /** Details row density: 0 compact, 1 normal, 2 comfy. */
  density: number;
  /** Sidebar "Recent" section expanded. */
  recentOpen: boolean;
  showHidden: boolean;
  showSystem: boolean;
  showExt: boolean;
  checkboxes: boolean;
  navOn: boolean;
  /** Right-hand pane. */
  pane: "off" | "details" | "preview";
  /** Pane the toolbar button brings back. */
  lastPane: "details" | "preview";
  previewW: number;
  sidebarW: number;
  pinned: string[];
  columns: ColId[];
  iconSet: "windows" | "lumen";
  openTo: "home:" | "thispc:";
  singleClick: boolean;
  confirmDelete: boolean;
  restoreTabs: boolean;
  fullPathTitle: boolean;
  showRecentFiles: boolean;
  expandToFolder: boolean;
  /** Use Windows' own Properties window. */
  nativeProps: boolean;
}

const SETTINGS_V = 3;

const DEFAULTS: Settings = {
  v: SETTINGS_V,
  view: "details",
  iconPx: 96,
  thumbs: true,
  folderSizes: false,
  density: 1,
  recentOpen: false,
  showHidden: false,
  showSystem: false,
  showExt: true,
  checkboxes: false,
  navOn: true,
  pane: "details",
  lastPane: "details",
  previewW: 300,
  sidebarW: 190,
  pinned: [],
  columns: ["name", "modified", "type", "size"],
  iconSet: "windows",
  openTo: "home:",
  singleClick: false,
  confirmDelete: false,
  restoreTabs: true,
  fullPathTitle: false,
  showRecentFiles: true,
  expandToFolder: false,
  nativeProps: true,
};

export function loadSettings(): Settings {
  const raw = load<Partial<Settings> & { previewOn?: boolean; view?: string }>("settings", {});
  const s = { ...DEFAULTS, ...raw } as Settings;
  if (!((raw.v ?? 0) >= 3)) {
    // v3: Explorer layout. The old grid became "large icons"; the preview pane keeps its state.
    if ((raw.view as string) === "grid") s.view = "icons";
    if (raw.v !== undefined) s.pane = raw.previewOn === false ? "off" : "preview";
    if (s.pane === "preview") s.lastPane = "preview";
    s.sidebarW = Math.max(s.sidebarW, DEFAULTS.sidebarW);
    s.v = SETTINGS_V;
  }
  if (!["icons", "small", "list", "details", "tiles", "content"].includes(s.view)) s.view = "details";
  if (!ICON_STEPS.includes(s.iconPx)) s.iconPx = 96;
  if (!Array.isArray(s.pinned)) s.pinned = [];
  if (!Array.isArray(s.columns) || s.columns[0] !== "name") s.columns = [...DEFAULTS.columns];
  s.density = clampInt(s.density, 0, 2, 1);
  return s;
}

// ---- per-folder views (Explorer remembers how you look at each folder) ---------

export interface FolderView {
  view: ViewMode;
  iconPx: number;
  sortKey: SortKey;
  sortAsc: boolean;
  groupBy: GroupBy;
  groupDesc: boolean;
}
const VIEWS_MAX = 400;
let views = load<Record<string, FolderView>>("views", {});

export function folderView(key: string): FolderView | undefined {
  return views[key] ?? views["*"];
}
export function setFolderView(key: string, v: FolderView): void {
  delete views[key];
  views[key] = v;
  const keys = Object.keys(views);
  if (keys.length > VIEWS_MAX) delete views[keys.find((k) => k !== "*")!];
  save("views", views);
}
/** Apply one view to every folder, or forget all of them. */
export function resetFolderViews(all?: FolderView): void {
  views = all ? { "*": all } : {};
  save("views", views);
}

export function saveSettings(s: Settings): void {
  save("settings", s);
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : dflt;
}

// ---- recent folders ----------------------------------------------------------

const RECENT_MAX = 12;

export function loadRecent(): string[] {
  const v = load<unknown>("recent", []);
  return Array.isArray(v) ? v.filter((p): p is string => typeof p === "string" && !!p).slice(0, RECENT_MAX) : [];
}

/** Moves `path` to the front (case-insensitive dedupe). Returns the new list, or null if unchanged. */
export function pushRecent(list: string[], path: string, keyOf: (p: string) => string): string[] | null {
  const k = keyOf(path);
  if (list.length && keyOf(list[0]) === k && list[0] === path) return null;
  const next = [path, ...list.filter((p) => keyOf(p) !== k)].slice(0, RECENT_MAX);
  save("recent", next);
  return next;
}
