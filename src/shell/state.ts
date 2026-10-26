// Tab + settings state. Tabs only hold light data (paths, names); the active tab's listing
// lives in the controller and is released when the tab is deactivated.

import type { GroupBy, SortKey } from "./sort";
import type { ViewMode } from "./filelist";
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
  filter: string;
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
    filter: "",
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
  thumbs: boolean;
  /** Lazily compute folder sizes for visible folders. */
  folderSizes: boolean;
  /** Grid tile size step (index into TILE_STEPS). */
  tileStep: number;
  /** Details row density: 0 compact, 1 normal, 2 comfy. */
  density: number;
  /** Sidebar "Recent" section expanded. */
  recentOpen: boolean;
  showHidden: boolean;
  previewOn: boolean;
  previewW: number;
  sidebarW: number;
  pinned: string[];
}

const SETTINGS_V = 2;

const DEFAULTS: Settings = {
  v: SETTINGS_V,
  view: "details",
  thumbs: true,
  folderSizes: false,
  tileStep: 1,
  density: 1,
  recentOpen: true,
  showHidden: false,
  previewOn: true,
  previewW: 320,
  sidebarW: 220,
  pinned: [],
};

export function loadSettings(): Settings {
  const s = { ...DEFAULTS, ...load<Partial<Settings>>("settings", {}) };
  if (s.view !== "details" && s.view !== "grid") s.view = "details";
  if (!Array.isArray(s.pinned)) s.pinned = [];
  if (!(s.v >= 2)) {
    // v2: shell thumbnails are cheap now, so they're on by default for everyone
    s.thumbs = true;
    s.v = SETTINGS_V;
  }
  s.tileStep = clampInt(s.tileStep, 0, 4, 1);
  s.density = clampInt(s.density, 0, 2, 1);
  return s;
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
