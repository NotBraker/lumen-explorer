// The explorer controller: owns tabs, the active listing and all user actions.

import { listen } from "@tauri-apps/api/event";
import { api, type DirChangedEvent, type Entry, type OpResult, type Place } from "../api";
import { kindOf } from "../kinds";
import { createPreviewPane, type PreviewPane } from "../media/preview";
import { openViewer } from "../media/viewer";
import { openOrganizer, undoLastSort } from "../ai/organizer";
import { openAskAi, openBatchRename, openDiskUsage, openDuplicates, openZipViewer } from "../tools";
import { copyText, el, errMsg, formatSize, toast } from "../ui/common";
import { closeMenu, menuOpen, showMenu, type MenuItem } from "./contextmenu";
import { confirmDialog, dialogOpen, promptText } from "./dialogs";
import { trackDrag, type DropTarget } from "./dnd";
import { listenExternalDrops, startNativeDrag } from "./dragout";
import { DENSITY_LABEL, FileList, ROW_HEIGHTS, TILE_STEPS, type ViewMode } from "./filelist";
import { FolderSizes } from "./foldersizes";
import { openPalette, type Command } from "./palette";
import { showProperties } from "./properties";
import { installKeys, type Binding } from "./keys";
import { basename, dirname, isInside, pathKey, samePath, titleFor } from "./paths";
import { Sidebar } from "./sidebar";
import { derive, GROUP_LABEL, searchSpec, isHeader, SORT_LABEL, sortInPlace, type Derived, type GroupBy, type Row, type SizeOf, type SortKey } from "./sort";
import { loadRecent, loadSettings, loadTabs, makeTab, pushHistory, pushRecent, saveSettings, saveTabs, type Settings, type Tab } from "./state";
import { TabStrip, tabTitle } from "./tabs";
import { Toolbar } from "./toolbar";

const VIEWER_KINDS = new Set(["video", "audio", "image", "text", "code"]);
/** Files the in-app viewer can show (PDFs use WebView2's built-in PDF viewer). */
const inViewer = (e: Entry) => !e.isDir && (VIEWER_KINDS.has(kindOf(e.ext)) || e.ext === "pdf");
const PREVIEW_DEBOUNCE = 120;
const LOADING_DELAY = 150;
const EMPTY: Derived = { rows: [], visible: [], matched: [] };
/** Quiet re-list after a "dir-changed" event (the backend already debounces too). */
const WATCH_DEBOUNCE = 250;
/** Re-sort by size once folder sizes stop arriving for this long. */
const RESORT_DELAY = 700;
const ASK_AI_MAX = 2000;

/** Shortcut labels shared by menus and the command palette. */
const KEY = {
  back: "Alt+←", forward: "Alt+→", up: "Alt+↑", refresh: "F5", newTab: "Ctrl+T", closeTab: "Ctrl+W",
  newFolder: "Ctrl+Shift+N", preview: "Ctrl+P", details: "Ctrl+1", grid: "Ctrl+2", zoomIn: "Ctrl+=",
  zoomOut: "Ctrl+-", zoomReset: "Ctrl+0", aiSort: "Ctrl+Shift+A", askAi: "Ctrl+Shift+Q", rename: "F2",
  terminal: "Ctrl+`", vscode: "Ctrl+Shift+E", properties: "Alt+Enter", palette: "Ctrl+K", selectAll: "Ctrl+A",
  address: "Ctrl+L", filter: "Ctrl+F", copyPath: "Ctrl+Shift+C", quickLook: "Space",
};

interface Clip {
  paths: string[];
  mode: "copy" | "cut";
  keys: Set<string>;
}

interface LoadOpts {
  /** Restore this scroll offset after loading (tab activation / refresh). */
  scrollTop?: number;
  /** Select + focus this key after loading. */
  focusKey?: string;
  /** Focus this row index if the focused key disappeared (after delete). */
  fallbackIndex?: number;
}

export class App {
  private settings: Settings = loadSettings();
  private tabs: Tab[] = [];
  private active!: Tab;
  private home = "C:\\";
  private places: Place[] = [];

  // active listing (only the active tab holds one)
  private entries: Entry[] = [];
  private parent: string | null = null;
  private sortedAs = "";
  private derived: Derived = EMPTY;
  private loadError: string | null = null;
  private loading = false;
  private navSeq = 0;
  private unvisited = new Set<number>();
  private searchTruncated = false;

  private clip: Clip | null = null;
  private dropKey: string | null = null;
  private pendingCollapse: string | null = null;
  private focusRow = -1;

  private list: FileList;
  private toolbar: Toolbar;
  private sidebar: Sidebar;
  private tabStrip: TabStrip;
  private preview: PreviewPane;
  private previewHost: HTMLElement;
  private previewTimer = 0;
  private previewEntry: Entry | null = null;
  private statusLeft: HTMLElement;
  private statusRight: HTMLElement;
  private statusRaf = 0;
  private banner: HTMLElement;
  private main: HTMLElement;
  private typeBuf = "";
  private typeTimer = 0;

  // v2: live refresh, folder sizes, recent folders
  private sizes = new FolderSizes(() => this.onFolderSize());
  private watchedKey: string | null = null;
  private dirTimer = 0;
  private quietSeq = 0;
  private resortTimer = 0;
  private sizeRaf = 0;
  private recent: string[] = loadRecent();

  constructor(root: HTMLElement) {
    this.list = new FileList({
      isSelected: (e) => this.active.selection.has(this.keyOf(e)),
      isFocused: (e) => this.active.focus === this.keyOf(e),
      isCut: (e) => !!this.clip && this.clip.mode === "cut" && this.clip.keys.has(pathKey(e.path)),
      isDropTarget: (e) => this.dropKey !== null && this.dropKey === pathKey(e.path),
      onPointerDown: (i, ev) => this.onListPointerDown(i, ev),
      onOpen: (i) => this.openRow(i),
      onMiddle: (i) => {
        const e = this.entryAt(i);
        if (e?.isDir) this.newTab(e.path, false);
      },
      onContext: (i, ev) => this.onListContext(i, ev),
      onToggleGroup: (h) => {
        const c = this.active.collapsed;
        if (c.has(h.id)) c.delete(h.id);
        else c.add(h.id);
        this.applyView();
      },
      onSort: (key) => this.setSort(key, this.active.sortKey === key ? !this.active.sortAsc : key === "modified" || key === "size" ? false : true),
      folderSizeText: (e) => (this.settings.folderSizes ? this.sizes.text(e.path) : ""),
      onVisibleChange: () => this.requestFolderSizes(),
      onZoom: (d) => this.zoom(d),
    });

    this.toolbar = new Toolbar({
      back: () => this.back(),
      forward: () => this.forward(),
      up: () => this.up(),
      refresh: () => this.refresh(),
      navigate: (p) => this.navigate(p),
      crumbMiddle: (p) => this.newTab(p, false),
      filterChanged: (t) => this.setFilter(t),
      filterSubmit: (deep) => this.filterSubmit(deep),
      filterEscape: () => this.filterEscape(),
      setView: (m) => this.setView(m),
      togglePreview: () => this.togglePreview(),
      sortMenu: (a) => this.showSortMenu(a),
      aiSort: () => this.aiSort(),
      overflow: (a) => this.showOverflow(a),
      focusList: () => this.list.focus(),
    });

    this.sidebar = new Sidebar({
      open: (p) => this.navigate(p),
      openInNewTab: (p) => this.newTab(p, false),
      context: (p, pinned, ev) =>
        showMenu(
          [
            { label: "Open", icon: "📂", action: () => this.navigate(p) },
            { label: "Open in new tab", icon: "➕", action: () => this.newTab(p, true) },
            { label: "Show in Windows Explorer", icon: "↗", action: () => this.reveal(p) },
            { label: "Copy path", icon: "📋", action: () => void copyText(p).then(() => toast("Path copied")) },
            "sep",
            pinned
              ? { label: "Unpin from sidebar", icon: "📌", action: () => this.unpin(p) }
              : { label: "Pin to sidebar", icon: "📌", action: () => this.pin(p) },
            "sep",
            { label: "Open terminal here", icon: "⌨", action: () => this.openTerminalAt(p) },
            { label: "Properties", icon: "ⓘ", action: () => showProperties([folderEntry(p)], this.sizes) },
          ],
          { x: ev.clientX, y: ev.clientY },
        ),
      recentToggled: (open) => {
        this.settings.recentOpen = open;
        this.persistSettings();
      },
    });

    this.tabStrip = new TabStrip({
      onActivate: (t) => this.activate(t),
      onClose: (t) => this.closeTab(t),
      onNew: () => this.newTab(this.home, true),
    });

    this.banner = el("div", { class: "search-banner" });
    const content = el("section", { class: "content" }, this.banner, this.list.el);
    this.previewHost = el("div", { class: "preview-body" });
    const previewResizer = el("div", { class: "resizer preview-resizer", title: "Drag to resize" });
    const preview = el("aside", { class: "preview" }, this.previewHost);
    const sidebarResizer = el("div", { class: "resizer sidebar-resizer" });
    this.main = el("main", { class: "main" }, this.sidebar.el, sidebarResizer, content, previewResizer, preview);
    this.statusLeft = el("div", { class: "status-left" });
    this.statusRight = el("div", { class: "status-right" });
    const status = el("footer", { class: "statusbar" }, this.statusLeft, this.statusRight);
    root.append(this.tabStrip.el, this.toolbar.el, this.main, status);

    this.preview = createPreviewPane(this.previewHost);
    this.makeResizer(previewResizer, -1, () => this.settings.previewW, (w) => (this.settings.previewW = w), 200, 900);
    this.makeResizer(sidebarResizer, 1, () => this.settings.sidebarW, (w) => (this.settings.sidebarW = w), 150, 400);
    this.applyLayout();
    this.sidebar.setPinned(this.settings.pinned);
    this.list.setMode(this.settings.view, false, this.settings.thumbs);
    this.list.setTileSize(TILE_STEPS[this.settings.tileStep]);
    this.list.setRowHeight(ROW_HEIGHTS[this.settings.density]);
    this.sidebar.setRecent(this.recent, this.settings.recentOpen);
    this.toolbar.setView(this.settings.view, this.settings.previewOn);

    this.installKeys();
    window.addEventListener("contextmenu", (e) => {
      if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) e.preventDefault();
    });
    window.addEventListener("dragstart", (e) => e.preventDefault());
    window.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
  }

  async start(): Promise<void> {
    // live refresh: the backend watches one folder at a time (see load / watch)
    listen<DirChangedEvent>("dir-changed", (ev) => this.onDirChanged(ev.payload?.path ?? "")).catch(() => {
      /* no watcher support: manual refresh still works */
    });
    this.listenForeignDrops();
    try {
      this.places = await api.listPlaces();
    } catch (e) {
      this.places = [];
      toast(`Couldn't load places: ${errMsg(e)}`, "error");
    }
    const home = this.places.find((p) => p.kind === "home") ?? this.places.find((p) => p.kind === "drive");
    if (home) this.home = home.path;
    // home folders first, then drives
    this.places.sort((a, b) => (a.kind === "drive" ? 1 : 0) - (b.kind === "drive" ? 1 : 0));
    this.sidebar.setPlaces(this.places);

    const saved = loadTabs();
    this.tabs = saved.tabs.length ? saved.tabs.map((t) => makeTab(t.path, t)) : [makeTab(this.home)];
    const idx = Math.min(Math.max(0, saved.active), this.tabs.length - 1);
    this.active = this.tabs[idx];
    for (const t of this.tabs) this.unvisited.add(t.id);
    this.renderChrome();
    await this.load();
    this.list.focus();
  }

  // ================================================================ helpers

  private keyOf(e: Entry): string {
    return this.active.search ? e.path : e.name;
  }

  private entryAt(i: number): Entry | null {
    const r: Row | undefined = this.derived.rows[i];
    return r && !isHeader(r) ? r : null;
  }

  private get inSearch(): boolean {
    return this.active.search !== null;
  }

  /** Index of the focused entry in the display rows (cached). */
  private focusedIndex(): number {
    const f = this.active.focus;
    if (f === null) return -1;
    const rows = this.derived.rows;
    const cached = rows[this.focusRow];
    if (cached && !isHeader(cached) && this.keyOf(cached) === f) return this.focusRow;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!isHeader(r) && this.keyOf(r) === f) return (this.focusRow = i);
    }
    return (this.focusRow = -1);
  }

  private focusedEntry(): Entry | null {
    const i = this.focusedIndex();
    return i >= 0 ? (this.derived.rows[i] as Entry) : null;
  }

  /** Selected entries in display order (filter-matching only). */
  selectedEntries(): Entry[] {
    const sel = this.active.selection;
    if (!sel.size) return [];
    const out: Entry[] = [];
    const all = this.derived.matched;
    for (let i = 0; i < all.length; i++) if (sel.has(this.keyOf(all[i]))) out.push(all[i]);
    return out;
  }

  /** Entries an action applies to: the selection, or the focused item. */
  private targets(): Entry[] {
    const s = this.selectedEntries();
    if (s.length) return s;
    const f = this.focusedEntry();
    return f ? [f] : [];
  }

  private persistSettings(): void {
    saveSettings(this.settings);
  }

  private persistTabs(): void {
    saveTabs(this.tabs, this.active);
  }

  // ================================================================ loading

  private async load(opts: LoadOpts = {}): Promise<void> {
    const tab = this.active;
    // restored tabs fall back to home if their folder is gone (first load only)
    const fallbackHome = this.unvisited.delete(tab.id);
    const seq = ++this.navSeq;
    this.loading = true;
    this.loadError = null;
    this.sizes.cancel();
    clearTimeout(this.resortTimer);
    this.renderChrome();
    this.showPreview(null);
    const loaderTimer = window.setTimeout(() => {
      if (seq === this.navSeq && this.loading) this.list.setOverlay(this.loaderNode());
    }, LOADING_DELAY);

    try {
      let entries: Entry[];
      if (tab.search) {
        const spec = searchSpec(tab.search.query);
        entries = await api.searchNames(tab.search.root, spec.text, spec.exts, spec.dirsOnly);
        if (seq !== this.navSeq) return;
        this.parent = null;
        this.searchTruncated = entries.length >= 2000;
        if (spec.pred) entries = entries.filter(spec.pred);
        this.unwatch();
      } else {
        const listing = await api.listDir(tab.path, this.settings.showHidden);
        if (seq !== this.navSeq) return; // a newer navigation won
        entries = listing.entries;
        if (listing.path && listing.path !== tab.path) {
          tab.path = listing.path; // backend's canonical form
          this.persistTabs();
        }
        this.parent = listing.parent;
        this.watch(tab.path);
        this.noteRecent(tab.path);
      }
      this.loading = false;
      this.entries = entries;
      this.sortedAs = "";
      this.list.setOverlay(null);

      // keep only selected keys that still exist
      if (tab.selection.size) {
        const kept = new Set<string>();
        for (const e of entries) {
          const k = this.keyOf(e);
          if (tab.selection.has(k)) kept.add(k);
        }
        tab.selection = kept;
      }
      if (opts.focusKey !== undefined) {
        tab.selection = new Set([opts.focusKey]);
        tab.focus = tab.anchor = opts.focusKey;
      }
      this.applyView(opts.scrollTop ?? 0);
      if (tab.focus !== null && this.focusedIndex() < 0) {
        tab.focus = null;
        if (opts.fallbackIndex !== undefined) {
          const i = this.list.move(Math.min(opts.fallbackIndex, this.derived.rows.length - 1), "up");
          const e = this.entryAt(i);
          if (e) {
            tab.focus = tab.anchor = this.keyOf(e);
            tab.selection = new Set([tab.focus]);
            this.selectionChanged();
          }
        }
      }
      if (opts.focusKey !== undefined) this.list.ensureVisible(this.focusedIndex());
      this.renderChrome();
    } catch (e) {
      if (seq !== this.navSeq) return;
      this.loading = false;
      if (fallbackHome && !samePath(tab.path, this.home)) {
        // restored tab whose folder vanished
        tab.path = this.home;
        this.persistTabs();
        await this.load();
        return;
      }
      this.entries = [];
      this.derived = EMPTY;
      this.list.setRows([], 0);
      this.unwatch();
      this.loadError = errMsg(e);
      this.list.setOverlay(this.errorNode(this.loadError));
      this.renderChrome();
      this.updateStatus();
    } finally {
      clearTimeout(loaderTimer);
    }
  }

  /** Re-sorts (only when the sort changed) and re-derives display rows. */
  private applyView(scrollTop?: number): void {
    const tab = this.active;
    const sortSig = `${tab.sortKey}:${tab.sortAsc}`;
    if (this.sortedAs !== sortSig) {
      sortInPlace(this.entries, tab.sortKey, tab.sortAsc, this.sizeOf());
      this.sortedAs = sortSig;
    }
    this.derived = derive(this.entries, tab.groupBy, tab.search ? "" : tab.filter, tab.collapsed);
    this.focusRow = -1;
    this.list.setSort(tab.sortKey, tab.sortAsc);
    this.list.setRows(this.derived.rows, scrollTop);
    if (!this.loading && !this.loadError) {
      if (!this.entries.length) this.list.setOverlay(this.emptyNode(tab.search ? "No matches found" : "This folder is empty"));
      else if (!this.derived.rows.length) this.list.setOverlay(this.emptyNode("No items match the filter"));
      else this.list.setOverlay(null);
    }
    this.selectionChanged();
  }

  private loaderNode(): HTMLElement {
    return el("div", { class: "state loading" }, el("div", { class: "spinner" }), el("div", {}, this.inSearch ? "Searching…" : "Loading…"));
  }

  private emptyNode(msg: string): HTMLElement {
    return el("div", { class: "state empty" }, el("div", { class: "state-icon" }, "🗂️"), el("div", { class: "state-msg" }, msg));
  }

  private errorNode(msg: string): HTMLElement {
    const retry = el("button", { class: "btn primary" }, "Retry");
    retry.addEventListener("click", () => this.refresh());
    const up = el("button", { class: "btn" }, "Go up");
    up.addEventListener("click", () => this.up());
    const home = el("button", { class: "btn" }, "Home");
    home.addEventListener("click", () => this.navigate(this.home));
    const denied = /denied|permission|os error 5\b/i.test(msg);
    return el(
      "div",
      { class: "state error" },
      el("div", { class: "state-icon" }, denied ? "🔒" : "⚠️"),
      el("div", { class: "state-title" }, denied ? "Access denied" : "Couldn't open this location"),
      el("div", { class: "state-msg" }, msg),
      el("div", { class: "state-actions" }, retry, up, home),
    );
  }

  // ================================================================ live refresh

  private watch(path: string): void {
    const k = pathKey(path);
    if (k === this.watchedKey) return;
    this.watchedKey = k;
    api.watchDir(path).catch(() => {
      if (this.watchedKey === k) this.watchedKey = null; // retried on the next load
    });
  }

  private unwatch(): void {
    if (this.watchedKey === null) return;
    this.watchedKey = null;
    api.unwatchDir().catch(() => {});
  }

  private onDirChanged(path: string): void {
    const tab = this.active;
    if (!path || tab.search || !samePath(path, tab.path)) return;
    this.sizes.invalidate(path);
    clearTimeout(this.dirTimer);
    this.dirTimer = window.setTimeout(() => void this.quietReload(), WATCH_DEBOUNCE);
  }

  /**
   * Re-lists the active folder in place: keeps scroll, selection, focus and the preview;
   * no loading overlay. Any user navigation (navSeq) wins over a quiet reload.
   */
  private async quietReload(): Promise<void> {
    const tab = this.active;
    if (tab.search || this.loadError) return;
    if (this.loading || dialogOpen()) {
      clearTimeout(this.dirTimer);
      this.dirTimer = window.setTimeout(() => void this.quietReload(), 500);
      return;
    }
    const seq = this.navSeq;
    const qs = ++this.quietSeq;
    const path = tab.path;
    let listing;
    try {
      listing = await api.listDir(path, this.settings.showHidden);
    } catch {
      return; // the next real navigation / refresh will show the error
    }
    if (seq !== this.navSeq || qs !== this.quietSeq || this.loading || tab !== this.active || tab.search || !samePath(path, tab.path)) return;
    const entries = listing.entries;
    if (tab.selection.size) {
      const kept = new Set<string>();
      for (const e of entries) if (tab.selection.has(e.name)) kept.add(e.name);
      tab.selection = kept;
    }
    // same file, unchanged: keep the preview pane (and any playing media) as is
    const pe = this.previewEntry;
    if (pe) {
      const ne = entries.find((e) => e.path === pe.path);
      if (ne && ne.size === pe.size && ne.modified === pe.modified) this.previewEntry = ne;
    }
    this.entries = entries;
    this.parent = listing.parent;
    this.sortedAs = "";
    this.applyView(this.list.scrollTop);
    if (tab.focus !== null && this.focusedIndex() < 0) tab.focus = null;
    if (this.inSearch === false && this.loadError === null) this.scheduleStatus();
  }

  // ================================================================ folder sizes

  private sizeOf(): SizeOf | undefined {
    if (!this.settings.folderSizes) return undefined;
    return (e) => (e.isDir ? this.sizes.bytes(e.path) : e.size);
  }

  private requestFolderSizes(): void {
    if (!this.settings.folderSizes || this.loading) return;
    this.sizes.want(this.list.visibleEntries());
  }

  private onFolderSize(): void {
    if (!this.sizeRaf) {
      this.sizeRaf = requestAnimationFrame(() => {
        this.sizeRaf = 0;
        if (this.settings.folderSizes) this.list.refreshSizes();
        this.scheduleStatus();
      });
    }
    if (this.settings.folderSizes && this.active.sortKey === "size") {
      clearTimeout(this.resortTimer);
      this.resortTimer = window.setTimeout(() => {
        this.sortedAs = "";
        this.applyView(this.list.scrollTop);
      }, RESORT_DELAY);
    }
  }

  private toggleFolderSizes(): void {
    this.settings.folderSizes = !this.settings.folderSizes;
    this.persistSettings();
    if (!this.settings.folderSizes) this.sizes.cancel();
    this.sortedAs = "";
    this.applyView(this.list.scrollTop);
    this.requestFolderSizes();
    toast(this.settings.folderSizes ? "Folder sizes on" : "Folder sizes off", "info", 1500);
  }

  // ================================================================ recent folders

  private noteRecent(path: string): void {
    const next = pushRecent(this.recent, path, pathKey);
    if (!next) return;
    this.recent = next;
    this.sidebar.setRecent(next, this.settings.recentOpen);
  }

  // ================================================================ navigation

  navigate(path: string, focusKey?: string): void {
    const tab = this.active;
    if (!tab.search && samePath(path, tab.path)) {
      this.refresh();
      return;
    }
    if (!tab.search) pushHistory(tab.back, tab.path);
    tab.fwd = [];
    this.goTo(path, focusKey);
  }

  private goTo(path: string, focusKey?: string): void {
    const tab = this.active;
    tab.path = path;
    tab.search = null;
    tab.selection = new Set();
    tab.focus = tab.anchor = null;
    tab.filter = "";
    tab.collapsed = new Set();
    tab.scrollTop = 0;
    this.releaseListing();
    this.toolbar.setFilter("");
    this.persistTabs();
    void this.load({ focusKey });
  }

  private releaseListing(): void {
    this.entries = [];
    this.derived = EMPTY;
    this.parent = null;
    this.list.setRows([], 0);
  }

  back(): void {
    const tab = this.active;
    if (tab.search) {
      this.exitSearch();
      return;
    }
    const prev = tab.back.pop();
    if (prev === undefined) return;
    pushHistory(tab.fwd, tab.path);
    const child = isInside(tab.path, prev) && !samePath(tab.path, prev) ? childName(tab.path, prev) : undefined;
    this.goTo(prev, child);
  }

  forward(): void {
    const tab = this.active;
    const next = tab.fwd.pop();
    if (next === undefined) return;
    pushHistory(tab.back, tab.path);
    this.goTo(next);
  }

  up(): void {
    const tab = this.active;
    if (tab.search) {
      this.exitSearch();
      return;
    }
    const parent = this.parent ?? (dirname(tab.path) || null);
    if (!parent || samePath(parent, tab.path)) return;
    this.navigate(parent, basename(tab.path));
  }

  refresh(): void {
    void this.load({ scrollTop: this.list.scrollTop });
  }

  // ================================================================ tabs

  newTab(path: string, activate: boolean): void {
    const t = makeTab(path, { sortKey: this.active?.sortKey, sortAsc: this.active?.sortAsc, groupBy: this.active?.groupBy });
    const at = this.active ? this.tabs.indexOf(this.active) + 1 : this.tabs.length;
    // Chrome-style: background tabs open after the current one
    this.tabs.splice(at, 0, t);
    if (activate) this.activate(t);
    else {
      this.renderChrome();
      this.persistTabs();
      toast(`Opened “${titleFor(path)}” in a new tab`, "info", 1800);
    }
  }

  activate(t: Tab): void {
    if (t === this.active) return;
    this.active.scrollTop = this.list.scrollTop;
    this.releaseListing();
    this.active = t;
    this.toolbar.setFilter(t.search ? t.search.query : t.filter);
    this.persistTabs();
    void this.load({ scrollTop: t.scrollTop });
  }

  closeTab(t: Tab): void {
    const i = this.tabs.indexOf(t);
    if (i < 0) return;
    if (this.tabs.length === 1) {
      // closing the last tab resets it to home rather than quitting
      this.tabs[0] = makeTab(this.home, t);
      this.active = this.tabs[0];
      this.releaseListing();
      this.toolbar.setFilter("");
      this.persistTabs();
      void this.load();
      return;
    }
    this.tabs.splice(i, 1);
    if (t === this.active) {
      const next = this.tabs[Math.min(i, this.tabs.length - 1)];
      this.active = t; // so activate() saves nothing meaningful
      this.activate(next);
    } else {
      this.renderChrome();
      this.persistTabs();
    }
  }

  private cycleTab(d: 1 | -1): void {
    const i = this.tabs.indexOf(this.active);
    this.activate(this.tabs[(i + d + this.tabs.length) % this.tabs.length]);
  }

  // ================================================================ chrome

  private renderChrome(): void {
    const tab = this.active;
    this.tabStrip.render(this.tabs, tab);
    const searchLabel = tab.search ? `🔍 “${tab.search.query}” in` : null;
    this.toolbar.setPath(tab.search ? tab.search.root : tab.path, searchLabel);
    const canUp = tab.search !== null || !!(this.parent ?? dirname(tab.path));
    this.toolbar.setNav(tab.back.length > 0 || tab.search !== null, tab.fwd.length > 0, canUp);
    this.toolbar.setSearchMode(tab.search !== null);
    this.toolbar.setSortLabel(SORT_LABEL[tab.sortKey] + (tab.groupBy !== "none" ? " · " + GROUP_LABEL[tab.groupBy] : ""));
    this.sidebar.setCurrent(tab.search ? "" : tab.path);
    this.list.setMode(this.settings.view, tab.search !== null, this.settings.thumbs);
    document.title = `${tabTitle(tab)} — Lumen Explorer`;

    if (tab.search) {
      const back = el("button", { class: "btn small" }, "← Back to folder");
      back.addEventListener("click", () => this.exitSearch());
      const n = this.entries.length;
      this.banner.replaceChildren(
        el("span", { class: "sb-q" }, `Search results for “${tab.search.query}”`),
        el("span", { class: "sb-in" }, `in ${tab.search.root}`),
        el("span", { class: "sb-n" }, this.loading ? "searching…" : `${n.toLocaleString()} found${this.searchTruncated ? " (limit reached)" : ""}`),
        back,
      );
      this.banner.classList.add("on");
    } else {
      this.banner.classList.remove("on");
    }
  }

  private applyLayout(): void {
    const s = this.main.style;
    s.setProperty("--sidebar-w", this.settings.sidebarW + "px");
    s.setProperty("--preview-w", this.settings.previewW + "px");
    this.main.classList.toggle("no-preview", !this.settings.previewOn);
  }

  private makeResizer(h: HTMLElement, sign: 1 | -1, get: () => number, set: (w: number) => void, min: number, max: number): void {
    h.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      h.setPointerCapture(e.pointerId);
      const x0 = e.clientX;
      const w0 = get();
      h.classList.add("active");
      const move = (ev: PointerEvent) => {
        set(Math.round(Math.max(min, Math.min(max, w0 + sign * (ev.clientX - x0)))));
        this.applyLayout();
      };
      const upFn = () => {
        h.classList.remove("active");
        h.removeEventListener("pointermove", move);
        h.removeEventListener("pointerup", upFn);
        this.persistSettings();
      };
      h.addEventListener("pointermove", move);
      h.addEventListener("pointerup", upFn);
    });
  }

  private scheduleStatus(): void {
    if (this.statusRaf) return;
    this.statusRaf = 1;
    queueMicrotask(() => {
      this.statusRaf = 0;
      this.updateStatus();
    });
  }

  private updateStatus(): void {
    const tab = this.active;
    const total = this.entries.length;
    const shown = this.derived.matched.length;
    const parts: string[] = [];
    if (this.loadError) parts.push("—");
    else if (shown !== total) parts.push(`${shown.toLocaleString()} of ${total.toLocaleString()} items`);
    else parts.push(`${total.toLocaleString()} item${total === 1 ? "" : "s"}`);
    if (tab.selection.size) {
      const sel = this.selectedEntries();
      let bytes = 0;
      let sized = 0;
      let partial = false;
      for (const e of sel) {
        if (!e.isDir) {
          bytes += e.size;
          sized++;
        } else {
          const s = this.sizes.get(e.path);
          if (s) {
            bytes += s.bytes;
            sized++;
            partial ||= s.partial;
          } else partial = true; // folder of unknown size: total is a lower bound
        }
      }
      const pre = partial && sized ? "≥ " : "";
      parts.push(`${sel.length.toLocaleString()} selected${sized ? ` (${pre}${formatSize(bytes)})` : ""}`);
    }
    this.statusLeft.textContent = parts.join("  ·  ");
    const right: string[] = [];
    if (this.clip) right.push(`${this.clip.mode === "cut" ? "✂" : "⧉"} ${this.clip.paths.length} on clipboard`);
    if (tab.filter && !tab.search) right.push(`Filter: ${tab.filter}`);
    right.push(`Sorted by ${SORT_LABEL[tab.sortKey]} ${tab.sortAsc ? "↑" : "↓"}`);
    if (tab.groupBy !== "none") right.push(`Grouped by ${GROUP_LABEL[tab.groupBy]}`);
    if (this.settings.showHidden) right.push("Hidden shown");
    this.statusRight.textContent = right.join("  ·  ");
  }

  // ================================================================ selection

  private selectionChanged(): void {
    this.list.refreshClasses();
    this.scheduleStatus();
    this.syncPreview();
    this.toolbar.setAiEnabled(!this.inSearch && this.active.selection.size > 0);
  }

  private selectOnly(key: string): void {
    const tab = this.active;
    tab.selection = new Set([key]);
    tab.focus = tab.anchor = key;
  }

  private selectRange(from: number, to: number, add: boolean): void {
    const tab = this.active;
    const rows = this.derived.rows;
    if (!add) tab.selection = new Set();
    const a = Math.max(0, Math.min(from, to));
    const b = Math.min(rows.length - 1, Math.max(from, to));
    for (let i = a; i <= b; i++) {
      const r = rows[i];
      if (!isHeader(r)) tab.selection.add(this.keyOf(r));
    }
  }

  private anchorIndex(): number {
    const tab = this.active;
    if (tab.anchor === null) return -1;
    const rows = this.derived.rows;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!isHeader(r) && this.keyOf(r) === tab.anchor) return i;
    }
    return -1;
  }

  selectAll(): void {
    const tab = this.active;
    const s = new Set<string>();
    for (const e of this.derived.visible) s.add(this.keyOf(e));
    tab.selection = s;
    this.selectionChanged();
  }

  private clearSelection(): void {
    const tab = this.active;
    if (!tab.selection.size) return;
    tab.selection = new Set();
    this.selectionChanged();
  }

  /** Moves focus to row i. mode: replace selection, extend range, or move focus only. */
  private focusTo(i: number, mode: "replace" | "range" | "focus"): void {
    const e = this.entryAt(i);
    if (!e) return;
    const tab = this.active;
    const k = this.keyOf(e);
    if (mode === "replace") this.selectOnly(k);
    else if (mode === "range") {
      let a = this.anchorIndex();
      if (a < 0) {
        a = i;
        tab.anchor = k;
      }
      this.selectRange(a, i, false);
      tab.focus = k;
    } else tab.focus = k;
    this.focusRow = i;
    this.list.ensureVisible(i);
    this.selectionChanged();
  }

  private onListPointerDown(i: number, ev: PointerEvent): void {
    this.list.focus();
    const tab = this.active;
    this.pendingCollapse = null;
    if (i < 0) {
      if (!ev.ctrlKey && !ev.shiftKey) this.clearSelection();
      return;
    }
    const e = this.entryAt(i);
    if (!e) return;
    const k = this.keyOf(e);
    if (ev.shiftKey) {
      const a = this.anchorIndex();
      this.selectRange(a < 0 ? i : a, i, ev.ctrlKey);
      if (a < 0) tab.anchor = k;
      tab.focus = k;
    } else if (ev.ctrlKey) {
      if (tab.selection.has(k)) tab.selection.delete(k);
      else tab.selection.add(k);
      tab.focus = tab.anchor = k;
    } else if (!tab.selection.has(k)) {
      this.selectOnly(k);
    } else {
      tab.focus = tab.anchor = k;
      this.pendingCollapse = k;
    }
    this.focusRow = i;
    this.selectionChanged();
    if (!tab.selection.has(k)) return;

    const dragged = this.selectedEntries();
    const draggedKeys = new Set(dragged.map((d) => pathKey(d.path)));
    trackDrag(ev, {
      label: dragged.length === 1 ? `“${dragged[0].name}”` : `${dragged.length} items`,
      resolve: (t) => this.resolveDrop(t, draggedKeys),
      onDrop: (dest, copy) => void this.transfer(dragged.map((d) => d.path), dest, copy ? "copy" : "move"),
      onLeaveWindow: () => void startNativeDrag(dragged.map((d) => d.path), dragged.length === 1 ? dragged[0].name : `${dragged.length} items`),
      onClick: () => {
        if (this.pendingCollapse !== null && !ev.ctrlKey && !ev.shiftKey) {
          this.selectOnly(this.pendingCollapse);
          this.selectionChanged();
        }
        this.pendingCollapse = null;
      },
    });
  }

  private resolveDrop(t: Element | null, dragged: Set<string>): DropTarget | null {
    if (!t) return null;
    const sb = t.closest<HTMLElement>(".sb-item");
    if (sb?.dataset.path) {
      const path = sb.dataset.path;
      if (dragged.has(pathKey(path))) return null;
      return { path, highlight: (on) => sb.classList.toggle("drop", on) };
    }
    const i = this.list.indexAtElement(t);
    const e = this.entryAt(i);
    if (!e || !e.isDir || dragged.has(pathKey(e.path))) return null;
    const key = pathKey(e.path);
    return {
      path: e.path,
      highlight: (on) => {
        this.dropKey = on ? key : this.dropKey === key ? null : this.dropKey;
        this.list.refreshClasses();
      },
    };
  }

  // ================================================================ open

  private openRow(i: number): void {
    const e = this.entryAt(i);
    if (e) this.openEntry(e);
  }

  openEntry(e: Entry): void {
    if (e.isDir) {
      this.navigate(e.path);
      return;
    }
    if (e.ext === "zip") {
      openZipViewer(e);
      return;
    }
    if (inViewer(e)) {
      const vis = this.derived.visible;
      const idx = vis.indexOf(e);
      this.showPreview(null); // release preview media before the viewer takes over
      openViewer(vis, Math.max(0, idx));
      return;
    }
    this.openExternal(e.path);
  }

  private openExternal(path: string): void {
    api.openExternal(path).catch((err) => toast(`Couldn't open: ${errMsg(err)}`, "error"));
  }

  private reveal(path: string): void {
    api.reveal(path).catch((err) => toast(`Couldn't show in Explorer: ${errMsg(err)}`, "error"));
  }

  // ================================================================ preview

  private syncPreview(): void {
    if (!this.settings.previewOn) return;
    const tab = this.active;
    let target: Entry | null = null;
    if (tab.selection.size === 1) {
      const f = this.focusedEntry();
      target = f && tab.selection.has(this.keyOf(f)) ? f : this.selectedEntries()[0] ?? null;
    }
    if (target === this.previewEntry && !this.previewTimer) return;
    clearTimeout(this.previewTimer);
    this.previewTimer = 0;
    if (!target) {
      this.showPreview(null);
      return;
    }
    const t = target;
    this.previewTimer = window.setTimeout(() => {
      this.previewTimer = 0;
      if (t !== this.previewEntry) {
        this.previewEntry = t;
        this.preview.show(t);
      }
    }, PREVIEW_DEBOUNCE);
  }

  private showPreview(e: Entry | null): void {
    clearTimeout(this.previewTimer);
    this.previewTimer = 0;
    if (e === this.previewEntry) return;
    this.previewEntry = e;
    this.preview.show(e);
  }

  togglePreview(): void {
    this.settings.previewOn = !this.settings.previewOn;
    this.persistSettings();
    this.applyLayout();
    this.toolbar.setView(this.settings.view, this.settings.previewOn);
    if (this.settings.previewOn) this.syncPreview();
    else this.showPreview(null);
  }

  // ================================================================ view / sort / filter

  setView(mode: ViewMode): void {
    if (mode === this.settings.view) return;
    const focus = this.focusedIndex();
    this.settings.view = mode;
    this.persistSettings();
    this.toolbar.setView(mode, this.settings.previewOn);
    this.list.setMode(mode, this.inSearch, this.settings.thumbs);
    if (focus >= 0) this.list.ensureVisible(focus);
  }

  private setThumbs(on: boolean): void {
    this.settings.thumbs = on;
    this.persistSettings();
    this.list.setMode(this.settings.view, this.inSearch, on);
  }

  setSort(key: SortKey, asc: boolean): void {
    const tab = this.active;
    tab.sortKey = key;
    tab.sortAsc = asc;
    this.persistTabs();
    this.applyView(0);
    const f = this.focusedIndex();
    if (f >= 0) this.list.ensureVisible(f);
    this.renderChrome();
  }

  private setGroup(g: GroupBy): void {
    const tab = this.active;
    tab.groupBy = g;
    tab.collapsed = new Set();
    this.persistTabs();
    this.applyView(0);
    this.renderChrome();
  }

  private setFilter(text: string): void {
    const tab = this.active;
    if (tab.search) return; // the box holds the search query; Enter re-runs it
    if (text === tab.filter) return;
    tab.filter = text;
    this.applyView(0);
  }

  private filterSubmit(deep: boolean): void {
    const tab = this.active;
    const q = (tab.search ? (this.toolbarFilterValue() ?? tab.search.query) : tab.filter).trim();
    if (tab.search || deep) {
      if (!q) return;
      this.runSearch(q);
      return;
    }
    // plain Enter: jump into the list
    this.list.focus();
    if (this.focusedIndex() < 0) this.focusTo(this.list.move(-1, "home"), "replace");
  }

  private toolbarFilterValue(): string | null {
    const input = this.toolbar.el.querySelector<HTMLInputElement>(".filter-input");
    return input ? input.value : null;
  }

  private filterEscape(): void {
    const tab = this.active;
    if (tab.search) this.exitSearch();
    else if (tab.filter) {
      this.toolbar.setFilter("");
      this.setFilter("");
    } else this.list.focus();
  }

  private runSearch(q: string): void {
    const tab = this.active;
    const root = tab.search ? tab.search.root : tab.path;
    if (!tab.search) tab.scrollTop = this.list.scrollTop;
    tab.search = { query: q, root };
    tab.selection = new Set();
    tab.focus = tab.anchor = null;
    tab.collapsed = new Set();
    this.releaseListing();
    this.toolbar.setFilter(q);
    void this.load();
  }

  exitSearch(): void {
    const tab = this.active;
    if (!tab.search) return;
    tab.path = tab.search.root;
    tab.search = null;
    tab.filter = "";
    tab.selection = new Set();
    tab.focus = tab.anchor = null;
    this.releaseListing();
    this.toolbar.setFilter("");
    void this.load({ scrollTop: tab.scrollTop });
    this.list.focus();
  }

  private showSortMenu(anchor: HTMLElement): void {
    const tab = this.active;
    const keys: SortKey[] = ["name", "kind", "ext", "size", "modified"];
    const groups: GroupBy[] = ["none", "kind", "date", "size"];
    showMenu(
      [
        { heading: "Sort by" },
        ...keys.map<MenuItem>((k) => ({ label: SORT_LABEL[k], checked: tab.sortKey === k, action: () => this.setSort(k, tab.sortAsc) })),
        "sep",
        { label: "Ascending", checked: tab.sortAsc, action: () => this.setSort(tab.sortKey, true) },
        { label: "Descending", checked: !tab.sortAsc, action: () => this.setSort(tab.sortKey, false) },
        "sep",
        { heading: "Group by" },
        ...groups.map<MenuItem>((g) => ({ label: GROUP_LABEL[g], checked: tab.groupBy === g, action: () => this.setGroup(g) })),
      ],
      anchor,
    );
  }

  private showOverflow(anchor: HTMLElement): void {
    const tab = this.active;
    const isPinned = this.settings.pinned.some((p) => samePath(p, tab.path));
    showMenu(
      [
        { label: "Command palette…", icon: "⌘", shortcut: KEY.palette, action: () => this.openPalette() },
        "sep",
        { label: "New folder", icon: "📁", shortcut: KEY.newFolder, disabled: this.inSearch, action: () => void this.newFolder() },
        { label: "New tab", icon: "➕", shortcut: KEY.newTab, action: () => this.newTab(this.home, true) },
        "sep",
        { label: "Ask AI about selection…", icon: "💬", shortcut: KEY.askAi, action: () => this.askAi() },
        { label: "Undo last AI sort", icon: "↶", action: () => void undoLastSort(() => this.refresh()) },
        { label: "Find duplicates…", icon: "⧉", action: () => this.findDuplicates() },
        { label: "Disk usage…", icon: "◔", action: () => this.diskUsage() },
        "sep",
        { label: "Open terminal here", icon: "⌨", shortcut: KEY.terminal, action: () => this.openTerminalAt() },
        { label: "Open in VS Code", icon: "⟨⟩", shortcut: KEY.vscode, action: () => this.openVscodeAt() },
        "sep",
        { label: "Show hidden files", checked: this.settings.showHidden, action: () => this.toggleHidden() },
        { label: "Thumbnails in grid", checked: this.settings.thumbs, action: () => this.setThumbs(!this.settings.thumbs) },
        { label: "Show folder sizes", checked: this.settings.folderSizes, action: () => this.toggleFolderSizes() },
        { label: "Preview pane", checked: this.settings.previewOn, shortcut: KEY.preview, action: () => this.togglePreview() },
        "sep",
        isPinned
          ? { label: "Unpin this folder", icon: "📌", disabled: this.inSearch, action: () => this.unpin(tab.path) }
          : { label: "Pin this folder", icon: "📌", disabled: this.inSearch, action: () => this.pin(tab.path) },
        { label: "Copy folder path", icon: "📋", action: () => void copyText(tab.search?.root ?? tab.path).then(() => toast("Path copied")) },
        { label: "Open in Windows Explorer", icon: "↗", action: () => this.openExternal(tab.search?.root ?? tab.path) },
        { label: "Folder properties", icon: "ⓘ", action: () => showProperties([folderEntry(this.currentDir())], this.sizes) },
      ],
      anchor,
    );
  }

  private toggleHidden(): void {
    this.settings.showHidden = !this.settings.showHidden;
    this.persistSettings();
    this.refresh();
  }

  // ================================================================ pins

  private pin(path: string): void {
    if (this.settings.pinned.some((p) => samePath(p, path))) return;
    this.settings.pinned.push(path);
    this.persistSettings();
    this.sidebar.setPinned(this.settings.pinned);
  }

  private unpin(path: string): void {
    this.settings.pinned = this.settings.pinned.filter((p) => !samePath(p, path));
    this.persistSettings();
    this.sidebar.setPinned(this.settings.pinned);
  }

  // ================================================================ context menu

  private onListContext(i: number, ev: MouseEvent): void {
    const tab = this.active;
    const e = this.entryAt(i);
    if (e) {
      const k = this.keyOf(e);
      if (!tab.selection.has(k)) this.selectOnly(k);
      else tab.focus = k;
      this.focusRow = i;
      this.selectionChanged();
    } else if (!ev.ctrlKey) {
      this.clearSelection();
    }
    const sel = this.selectedEntries();
    const one = sel.length === 1 ? sel[0] : null;
    const at = { x: ev.clientX, y: ev.clientY };
    const search = this.inSearch;
    const canPaste = !!this.clip && !search;

    if (!sel.length) {
      showMenu(
        [
          { label: "Paste", icon: "📋", shortcut: "Ctrl+V", disabled: !canPaste, action: () => void this.paste() },
          { label: "New folder", icon: "📁", shortcut: "Ctrl+Shift+N", disabled: search, action: () => void this.newFolder() },
          "sep",
          { label: "Refresh", icon: "⟳", shortcut: "F5", action: () => this.refresh() },
          { label: "Select all", icon: "", shortcut: "Ctrl+A", action: () => this.selectAll() },
          "sep",
          { label: "Open terminal here", icon: "⌨", shortcut: KEY.terminal, action: () => this.openTerminalAt() },
          { label: "Open in VS Code", icon: "⟨⟩", shortcut: KEY.vscode, action: () => this.openVscodeAt() },
          "sep",
          { label: "Ask AI about this folder…", icon: "💬", shortcut: KEY.askAi, action: () => this.askAi() },
          { label: "Find duplicates…", icon: "⧉", action: () => this.findDuplicates() },
          { label: "Disk usage…", icon: "◔", action: () => this.diskUsage() },
          "sep",
          { label: "Copy folder path", icon: "🔗", action: () => void copyText(tab.search?.root ?? tab.path).then(() => toast("Path copied")) },
          { label: "Open in Windows Explorer", icon: "↗", action: () => this.openExternal(tab.search?.root ?? tab.path) },
          { label: "Properties", icon: "ⓘ", shortcut: KEY.properties, action: () => showProperties([folderEntry(this.currentDir())], this.sizes) },
        ],
        at,
      );
      return;
    }

    const items: MenuItem[] = [
      { label: "Open", icon: "📂", shortcut: "Enter", action: () => this.openEntry(one ?? sel[0]) },
    ];
    if (one?.isDir) {
      items.push({ label: "Open in new tab", icon: "➕", action: () => this.newTab(one.path, true) });
    }
    if (one && !one.isDir) {
      items.push({ label: "Open with default app", icon: "🚀", action: () => this.openExternal(one.path) });
    }
    items.push(
      { label: "Show in Windows Explorer", icon: "↗", action: () => this.reveal((one ?? sel[0]).path) },
      "sep",
      { label: "Copy", icon: "⧉", shortcut: "Ctrl+C", action: () => this.toClipboard("copy") },
      { label: "Cut", icon: "✂", shortcut: "Ctrl+X", action: () => this.toClipboard("cut") },
      { label: one?.isDir ? `Paste into “${one.name}”` : "Paste", icon: "📋", shortcut: one?.isDir ? "" : "Ctrl+V", disabled: !this.clip || (search && !one?.isDir), action: () => void this.paste(one?.isDir ? one.path : undefined) },
      "sep",
      sel.length > 1
        ? { label: "Batch rename…", icon: "✎", shortcut: KEY.rename, disabled: !this.canBatchRename(sel), action: () => this.batchRename() }
        : { label: "Rename", icon: "✎", shortcut: KEY.rename, action: () => void this.rename() },
      { label: "Delete", icon: "🗑", shortcut: "Del", danger: true, action: () => void this.deleteSelected() },
      { label: sel.length > 1 ? "Copy paths" : "Copy path", icon: "🔗", action: () => this.copyPaths() },
      "sep",
      { label: "AI Sort selection…", icon: "✨", shortcut: KEY.aiSort, disabled: search, action: () => this.aiSort() },
      { label: "Ask AI about selection…", icon: "💬", shortcut: KEY.askAi, action: () => this.askAi() },
      "sep",
    );
    if (one?.isDir) {
      items.push(
        { label: "Open terminal here", icon: "⌨", action: () => this.openTerminalAt(one.path) },
        { label: "Open in VS Code", icon: "⟨⟩", action: () => this.openVscodeAt(one.path) },
      );
    }
    items.push(
      { label: "New folder", icon: "📁", shortcut: KEY.newFolder, disabled: search, action: () => void this.newFolder() },
      { label: "Refresh", icon: "⟳", shortcut: KEY.refresh, action: () => this.refresh() },
      { label: "Properties", icon: "ⓘ", shortcut: KEY.properties, action: () => showProperties(sel, this.sizes) },
    );
    if (one?.isDir) {
      const pinned = this.settings.pinned.some((p) => samePath(p, one.path));
      items.push(
        pinned
          ? { label: "Unpin from sidebar", icon: "📌", action: () => this.unpin(one.path) }
          : { label: "Pin to sidebar", icon: "📌", action: () => this.pin(one.path) },
      );
    }
    showMenu(items, at);
  }

  // ================================================================ file operations

  private copyPaths(): void {
    const paths = this.targets().map((e) => e.path);
    if (!paths.length) return;
    void copyText(paths.join("\r\n")).then(() => toast(paths.length > 1 ? `${paths.length} paths copied` : "Path copied"));
  }

  private toClipboard(mode: "copy" | "cut"): void {
    const t = this.targets();
    if (!t.length) return;
    const paths = t.map((e) => e.path);
    this.clip = { paths, mode, keys: new Set(mode === "cut" ? paths.map(pathKey) : []) };
    this.list.refreshClasses();
    this.scheduleStatus();
    toast(`${mode === "cut" ? "Cut" : "Copied"} ${paths.length === 1 ? `“${t[0].name}”` : `${paths.length} items`}`, "info", 1600);
  }

  private async paste(dest?: string): Promise<void> {
    const clip = this.clip;
    if (!clip) return;
    const target = dest ?? (this.inSearch ? null : this.active.path);
    if (!target) return;
    if (clip.mode === "cut" && clip.paths.every((p) => samePath(dirname(p), target))) {
      toast("Items are already in this folder");
      return;
    }
    if (clip.paths.some((p) => isInside(target, p))) {
      toast("Can't paste a folder into itself", "error");
      return;
    }
    const ok = await this.transfer(clip.paths, target, clip.mode === "cut" ? "move" : "copy");
    if (ok && clip.mode === "cut") {
      this.clip = null;
      this.scheduleStatus();
    }
  }

  /** Files dragged in from other apps: drop on a folder row/sidebar place, else the current folder. */
  private listenForeignDrops(): void {
    let hl: DropTarget | null = null;
    const setHl = (t: DropTarget | null) => {
      if (hl && t && hl.path === t.path) return;
      hl?.highlight(false);
      hl = t;
      hl?.highlight(true);
    };
    const targetAt = (x: number, y: number) => this.resolveDrop(document.elementFromPoint(x, y), new Set());
    listenExternalDrops({
      hover: (x, y) => setHl(targetAt(x, y)),
      leave: () => setHl(null),
      drop: (paths, x, y) => {
        const dest = targetAt(x, y)?.path ?? (this.inSearch ? null : this.currentDir());
        if (!dest) {
          toast("Drop onto a folder (search results have no single folder)", "error");
          return;
        }
        // Same rule as Windows Explorer: same drive moves, another drive copies.
        const drive = (p: string) => p.slice(0, 2).toLowerCase();
        const mode = paths.every((p) => drive(p) === drive(dest)) ? "move" : "copy";
        void this.transfer(paths, dest, mode);
      },
    }).catch(() => {
      /* drag-drop events unavailable */
    });
  }

  private async transfer(paths: string[], dest: string, mode: "copy" | "move"): Promise<boolean> {
    if (mode === "move" && paths.every((p) => samePath(dirname(p), dest))) return false;
    if (paths.some((p) => isInside(dest, p))) {
      toast("Can't move a folder into itself", "error");
      return false;
    }
    const verb = mode === "copy" ? "Copied" : "Moved";
    try {
      const res = mode === "copy" ? await api.copyEntries(paths, dest) : await api.moveEntries(paths, dest);
      this.report(res, `${verb} to ${titleFor(dest)}`);
      this.refresh();
      return res.failed.length === 0 || res.done > 0;
    } catch (e) {
      toast(`${mode === "copy" ? "Copy" : "Move"} failed: ${errMsg(e)}`, "error", 6000);
      return false;
    }
  }

  private report(res: OpResult, what: string): void {
    if (!res.failed.length) {
      toast(`${what}: ${res.done} item${res.done === 1 ? "" : "s"}`, "ok");
      return;
    }
    const list = res.failed.slice(0, 4).map((f) => `${basename(f.item)}: ${f.error}`).join("\n");
    const more = res.failed.length > 4 ? `\n…and ${res.failed.length - 4} more` : "";
    toast(`${what}: ${res.done} done, ${res.failed.length} failed\n${list}${more}`, "error", 8000);
  }

  async newFolder(): Promise<void> {
    if (this.inSearch) return;
    const dir = this.active.path;
    const existing = new Set(this.entries.map((e) => e.name.toLowerCase()));
    let name = "New folder";
    for (let n = 2; existing.has(name.toLowerCase()); n++) name = `New folder (${n})`;
    const v = await promptText({ title: "New folder", label: `In ${dir}`, value: name, okLabel: "Create" });
    if (!v) return;
    try {
      const created = await api.createFolder(dir, v);
      if (!samePath(this.active.path, dir)) return;
      await this.load({ scrollTop: this.list.scrollTop, focusKey: basename(created) || v });
    } catch (e) {
      toast(`Couldn't create folder: ${errMsg(e)}`, "error", 6000);
    }
  }

  async rename(): Promise<void> {
    const sel = this.selectedEntries();
    const e = sel.length === 1 ? sel[0] : sel.length === 0 ? this.focusedEntry() : null;
    if (!e) {
      if (sel.length > 1) toast("Select a single item to rename");
      return;
    }
    const v = await promptText({ title: e.isDir ? "Rename folder" : "Rename file", value: e.name, okLabel: "Rename", selectStem: !e.isDir });
    if (!v || v === e.name) return;
    try {
      const newPath = await api.renameEntry(e.path, v);
      const key = this.inSearch ? newPath : basename(newPath) || v;
      await this.load({ scrollTop: this.list.scrollTop, focusKey: key });
    } catch (err) {
      toast(`Couldn't rename: ${errMsg(err)}`, "error", 6000);
    }
  }

  async deleteSelected(): Promise<void> {
    const t = this.targets();
    if (!t.length) return;
    const ok = await confirmDialog({
      title: "Move to Recycle Bin?",
      message: t.length === 1 ? `“${t[0].name}” will be moved to the Recycle Bin.` : `${t.length} items will be moved to the Recycle Bin.`,
      detail: t.length > 1 ? t.map((e) => e.name) : undefined,
      okLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const idx = this.focusedIndex();
    try {
      const res = await api.deleteToTrash(t.map((e) => e.path));
      this.report(res, "Moved to Recycle Bin");
      if (this.clip) {
        const gone = new Set(t.map((e) => pathKey(e.path)));
        this.clip.paths = this.clip.paths.filter((p) => !gone.has(pathKey(p)));
        if (!this.clip.paths.length) this.clip = null;
      }
      await this.load({ scrollTop: this.list.scrollTop, fallbackIndex: Math.max(0, idx) });
    } catch (e) {
      toast(`Delete failed: ${errMsg(e)}`, "error", 6000);
    }
  }

  aiSort(): void {
    if (this.inSearch) {
      toast("AI Sort works inside a folder, not on search results");
      return;
    }
    const selected = this.selectedEntries();
    if (!selected.length) {
      toast("Select the items you want AI Sort to organise");
      return;
    }
    openOrganizer({ root: this.active.path, selected, onChanged: () => this.refresh() });
  }

  // ================================================================ v2 tools

  /** The folder actions apply to: the current folder, or the search root. */
  private currentDir(): string {
    return this.active.search?.root ?? this.active.path;
  }

  private canBatchRename(sel: Entry[]): boolean {
    if (sel.length < 2) return false;
    const dir = dirname(sel[0].path);
    return sel.every((e) => samePath(dirname(e.path), dir));
  }

  private batchRename(): void {
    const sel = this.selectedEntries();
    if (sel.length < 2) {
      toast("Select two or more items to batch rename");
      return;
    }
    if (!this.canBatchRename(sel)) {
      toast("Batch rename works on items from a single folder", "error");
      return;
    }
    openBatchRename(sel, () => this.refresh());
  }

  private findDuplicates(): void {
    openDuplicates(this.currentDir(), () => this.refresh());
  }

  private diskUsage(): void {
    openDiskUsage(this.currentDir(), (p) => this.navigate(p));
  }

  private askAi(): void {
    let sel = this.selectedEntries();
    if (!sel.length) sel = this.entries.slice(0, ASK_AI_MAX);
    openAskAi(this.currentDir(), sel);
  }

  private openTerminalAt(path = this.currentDir()): void {
    api.openTerminal(path).catch((err) => toast(`Couldn't open a terminal: ${errMsg(err)}`, "error", 6000));
  }

  private openVscodeAt(path = this.currentDir()): void {
    api.openInVscode(path).catch((err) => toast(`Couldn't open VS Code: ${errMsg(err)}`, "error", 6000));
  }

  private properties(): void {
    const sel = this.selectedEntries();
    showProperties(sel.length ? sel : [folderEntry(this.currentDir())], this.sizes);
  }

  /** Space: open the focused file in the viewer, if it's something the viewer can show. */
  private quickLook(): void {
    const sel = this.selectedEntries();
    const e = this.focusedEntry() ?? (sel.length === 1 ? sel[0] : null);
    if (!e || !inViewer(e)) return;
    const vis = this.derived.visible;
    this.showPreview(null); // release preview media before the viewer takes over
    openViewer(vis, Math.max(0, vis.indexOf(e)));
  }

  // ================================================================ zoom

  private zoom(d: 1 | -1): void {
    if (this.settings.view === "grid") this.setTileStep(this.settings.tileStep + d);
    else this.setDensity(this.settings.density + d);
  }

  private zoomReset(): void {
    if (this.settings.view === "grid") this.setTileStep(1);
    else this.setDensity(1);
  }

  private setTileStep(step: number): void {
    const n = Math.max(0, Math.min(TILE_STEPS.length - 1, step));
    if (n !== this.settings.tileStep) {
      this.settings.tileStep = n;
      this.persistSettings();
      this.list.setTileSize(TILE_STEPS[n]);
      const f = this.focusedIndex();
      if (f >= 0) this.list.ensureVisible(f);
    }
    this.list.showHud(`Tiles ${TILE_STEPS[n]} px  ·  ${n + 1}/${TILE_STEPS.length}`);
  }

  private setDensity(d: number): void {
    const n = Math.max(0, Math.min(ROW_HEIGHTS.length - 1, d));
    if (n !== this.settings.density) {
      this.settings.density = n;
      this.persistSettings();
      this.list.setRowHeight(ROW_HEIGHTS[n]);
      const f = this.focusedIndex();
      if (f >= 0) this.list.ensureVisible(f);
    }
    this.list.showHud(`${DENSITY_LABEL[n]} rows`);
  }

  // ================================================================ command palette

  openPalette(): void {
    closeMenu();
    openPalette((q) => this.paletteSource(q));
  }

  private paletteSource(q: string): Command[] {
    const out: Command[] = [];
    const go = (p: string) => () => this.navigate(p);
    let path = q.trim().replace(/^"(.*)"$/, "$1");
    if (/^[A-Za-z]:$/.test(path)) path += "\\"; // a bare "C:" means the drive root here
    if (/^([A-Za-z]:[\\/]|\\\\[^\\])/.test(path)) {
      out.push({ id: "goto:" + path, label: `Go to ${path}`, group: "Path", icon: "➜", run: go(path) });
      out.push({ id: "goto-tab:" + path, label: `Open ${path} in a new tab`, group: "Path", icon: "➕", run: () => this.newTab(path, true) });
    }
    const seen = new Set<string>();
    const folder = (p: string, group: string, label = titleFor(p), icon = "📁") => {
      const k = group + pathKey(p);
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ id: `${group}:${p}`, label, hint: p, group, icon, run: go(p) });
    };
    for (const p of this.recent) folder(p, "Recent", titleFor(p), "🕘");
    for (const p of this.settings.pinned) folder(p, "Pinned", titleFor(p), "📌");
    out.push(...this.commands());
    for (const p of this.places) folder(p.path, p.kind === "drive" ? "Drive" : "Place", p.name || titleFor(p.path), p.kind === "drive" ? "💽" : "📍");
    return out;
  }

  /** Every action, for the command palette. */
  private commands(): Command[] {
    const tab = this.active;
    const search = this.inSearch;
    const sel = this.selectedEntries();
    const s = this.settings;
    const onOff = (on: boolean) => (on ? "On" : "Off");
    const isPinned = s.pinned.some((p) => samePath(p, tab.path));
    const c = (id: string, label: string, run: () => void, extra: Partial<Command> = {}): Command => ({ id, label, run, group: "Action", ...extra });
    const keys: SortKey[] = ["name", "kind", "ext", "size", "modified"];
    const groups: GroupBy[] = ["none", "kind", "date", "size"];
    return [
      c("back", "Go back", () => this.back(), { shortcut: KEY.back, icon: "←", disabled: !tab.back.length && !search }),
      c("forward", "Go forward", () => this.forward(), { shortcut: KEY.forward, icon: "→", disabled: !tab.fwd.length }),
      c("up", "Go up to parent folder", () => this.up(), { shortcut: KEY.up, icon: "↑" }),
      c("refresh", "Refresh", () => this.refresh(), { shortcut: KEY.refresh, icon: "⟳" }),
      c("home", "Go home", () => this.navigate(this.home), { icon: "🏠" }),
      c("address", "Edit address", () => this.toolbar.editAddress(), { shortcut: KEY.address, icon: "⌨" }),
      c("filter", "Filter / search this folder", () => this.toolbar.focusFilter(), { shortcut: KEY.filter, icon: "⌕" }),
      c("new-tab", "New tab", () => this.newTab(this.home, true), { shortcut: KEY.newTab, icon: "➕" }),
      c("close-tab", "Close tab", () => this.closeTab(this.active), { shortcut: KEY.closeTab, icon: "✕" }),
      c("new-folder", "New folder", () => void this.newFolder(), { shortcut: KEY.newFolder, icon: "📁", disabled: search }),
      c("select-all", "Select all", () => this.selectAll(), { shortcut: KEY.selectAll, icon: "☑" }),
      c("preview", "Toggle preview pane", () => this.togglePreview(), { shortcut: KEY.preview, icon: "◨", hint: onOff(s.previewOn) }),
      c("view-details", "View: Details", () => this.setView("details"), { shortcut: KEY.details, icon: "☰" }),
      c("view-grid", "View: Grid", () => this.setView("grid"), { shortcut: KEY.grid, icon: "▦" }),
      c("zoom-in", s.view === "grid" ? "Bigger tiles" : "Roomier rows", () => this.zoom(1), { shortcut: KEY.zoomIn, icon: "＋" }),
      c("zoom-out", s.view === "grid" ? "Smaller tiles" : "Denser rows", () => this.zoom(-1), { shortcut: KEY.zoomOut, icon: "－" }),
      c("zoom-reset", "Reset tile size / row density", () => this.zoomReset(), { shortcut: KEY.zoomReset, icon: "○" }),
      ...keys.map((k) => c("sort-" + k, `Sort by ${SORT_LABEL[k]}`, () => this.setSort(k, tab.sortAsc), { icon: tab.sortKey === k ? "✓" : "⇅" })),
      c("sort-asc", "Sort ascending", () => this.setSort(tab.sortKey, true), { icon: tab.sortAsc ? "✓" : "↑" }),
      c("sort-desc", "Sort descending", () => this.setSort(tab.sortKey, false), { icon: !tab.sortAsc ? "✓" : "↓" }),
      ...groups.map((g) => c("group-" + g, g === "none" ? "Don't group" : `Group by ${GROUP_LABEL[g]}`, () => this.setGroup(g), { icon: tab.groupBy === g ? "✓" : "▤" })),
      c("hidden", "Toggle hidden files", () => this.toggleHidden(), { icon: "👁", hint: onOff(s.showHidden) }),
      c("folder-sizes", "Toggle folder sizes", () => this.toggleFolderSizes(), { icon: "Σ", hint: onOff(s.folderSizes) }),
      c("thumbs", "Toggle thumbnails in grid", () => this.setThumbs(!s.thumbs), { icon: "🖼", hint: onOff(s.thumbs) }),
      c("ai-sort", "AI Sort selection…", () => this.aiSort(), { shortcut: KEY.aiSort, icon: "✨", disabled: search || !sel.length }),
      c("ask-ai", sel.length ? "Ask AI about selection…" : "Ask AI about this folder…", () => this.askAi(), { shortcut: KEY.askAi, icon: "💬" }),
      c("undo-ai", "Undo last AI sort", () => void undoLastSort(() => this.refresh()), { icon: "↶" }),
      c("rename", "Rename", () => void this.rename(), { shortcut: KEY.rename, icon: "✎", disabled: sel.length > 1 || (!sel.length && !this.focusedEntry()) }),
      c("batch-rename", "Batch rename…", () => this.batchRename(), { shortcut: KEY.rename, icon: "✎", disabled: !this.canBatchRename(sel) }),
      c("duplicates", "Find duplicates…", () => this.findDuplicates(), { icon: "⧉" }),
      c("disk-usage", "Disk usage…", () => this.diskUsage(), { icon: "◔" }),
      c("terminal", "Open terminal here", () => this.openTerminalAt(), { shortcut: KEY.terminal, icon: "⌨" }),
      c("vscode", "Open in VS Code", () => this.openVscodeAt(), { shortcut: KEY.vscode, icon: "⟨⟩" }),
      c("properties", sel.length ? "Properties" : "Folder properties", () => this.properties(), { shortcut: KEY.properties, icon: "ⓘ" }),
      c("copy-path", sel.length ? "Copy path" : "Copy folder path", () => (sel.length ? this.copyPaths() : void copyText(this.currentDir()).then(() => toast("Path copied"))), { shortcut: sel.length ? KEY.copyPath : undefined, icon: "🔗" }),
      c("explorer", "Open in Windows Explorer", () => this.openExternal(this.currentDir()), { icon: "↗" }),
      isPinned
        ? c("unpin", "Unpin this folder", () => this.unpin(tab.path), { icon: "📌", disabled: search })
        : c("pin", "Pin this folder", () => this.pin(tab.path), { icon: "📌", disabled: search }),
    ];
  }

  // ================================================================ keyboard

  private installKeys(): void {
    const nav = (dir: Parameters<FileList["move"]>[1]) => (e: KeyboardEvent) => {
      const i = this.list.move(this.focusedIndex(), dir);
      if (i < 0) return;
      this.focusTo(i, e.shiftKey ? "range" : e.ctrlKey ? "focus" : "replace");
    };
    const navKeys = (key: string, dir: Parameters<FileList["move"]>[1]): Binding => ({
      keys: [key, "shift+" + key, "ctrl+" + key, "ctrl+shift+" + key],
      run: nav(dir),
    });
    const bindings: Binding[] = [
      // tabs & global
      { keys: "ctrl+t", global: true, run: () => this.newTab(this.home, true) },
      { keys: "ctrl+w", global: true, run: () => this.closeTab(this.active) },
      { keys: "ctrl+tab", global: true, run: () => this.cycleTab(1) },
      { keys: "ctrl+shift+tab", global: true, run: () => this.cycleTab(-1) },
      { keys: ["ctrl+l", "alt+d", "f4"], global: true, run: () => this.toolbar.editAddress() },
      { keys: ["ctrl+f", "f3"], global: true, run: () => this.toolbar.focusFilter() },
      { keys: "ctrl+p", global: true, run: () => this.togglePreview() },
      { keys: ["f5", "ctrl+r"], global: true, run: () => this.refresh() },
      { keys: "alt+arrowleft", global: true, run: () => this.back() },
      { keys: "alt+arrowright", global: true, run: () => this.forward() },
      { keys: "alt+arrowup", global: true, run: () => this.up() },
      { keys: "ctrl+shift+n", global: true, run: () => void this.newFolder() },
      { keys: "ctrl+shift+a", global: true, run: () => this.aiSort() },
      { keys: "ctrl+1", global: true, run: () => this.setView("details") },
      { keys: "ctrl+2", global: true, run: () => this.setView("grid") },
      { keys: ["ctrl+k", "ctrl+shift+p"], global: true, run: () => this.openPalette() },
      { keys: "ctrl+`", global: true, run: () => this.openTerminalAt() },
      { keys: "ctrl+shift+e", global: true, run: () => this.openVscodeAt() },
      { keys: "ctrl+shift+q", global: true, run: () => this.askAi() },
      { keys: "alt+enter", run: () => this.properties() },
      { keys: ["ctrl+=", "ctrl++", "ctrl+shift++", "ctrl+shift+="], run: () => this.zoom(1) },
      { keys: ["ctrl+-", "ctrl+shift+_"], run: () => this.zoom(-1) },
      { keys: "ctrl+0", run: () => this.zoomReset() },
      // list
      { keys: "backspace", run: () => this.back() },
      { keys: "enter", run: () => { const e = this.focusedEntry() ?? this.selectedEntries()[0]; if (e) this.openEntry(e); } },
      { keys: "f2", run: () => (this.selectedEntries().length >= 2 ? this.batchRename() : void this.rename()) },
      {
        keys: "space",
        run: (e) => {
          if (this.typeBuf) this.typeToSelect(e); // a space inside a type-ahead name
          else if (!e.repeat) this.quickLook();
        },
      },
      { keys: "delete", run: () => void this.deleteSelected() },
      { keys: "ctrl+a", run: () => this.selectAll() },
      { keys: "ctrl+c", run: () => this.toClipboard("copy") },
      { keys: "ctrl+x", run: () => this.toClipboard("cut") },
      { keys: "ctrl+v", run: () => void this.paste() },
      { keys: "ctrl+shift+c", run: () => this.copyPaths() },
      {
        keys: "escape",
        run: () => {
          if (this.inSearch) this.exitSearch();
          else if (this.active.filter) this.filterEscape();
          else if (this.clip?.mode === "cut") {
            this.clip = null;
            this.list.refreshClasses();
            this.scheduleStatus();
          } else this.clearSelection();
        },
      },
      {
        keys: "ctrl+space",
        run: () => {
          const f = this.focusedEntry();
          if (!f) return;
          const k = this.keyOf(f);
          const s = this.active.selection;
          if (s.has(k)) s.delete(k);
          else s.add(k);
          this.active.anchor = k;
          this.selectionChanged();
        },
      },
      navKeys("arrowup", "up"),
      navKeys("arrowdown", "down"),
      navKeys("arrowleft", "left"),
      navKeys("arrowright", "right"),
      navKeys("pageup", "pageup"),
      navKeys("pagedown", "pagedown"),
      navKeys("home", "home"),
      navKeys("end", "end"),
    ];
    installKeys(bindings, {
      blocked: () => dialogOpen() || menuOpen() || externalOverlayOpen(),
      fallback: (e) => this.typeToSelect(e),
    });
    window.addEventListener("blur", () => closeMenu());
  }

  private typeToSelect(e: KeyboardEvent): void {
    if (e.ctrlKey || e.altKey || e.metaKey || e.key.length !== 1) return;
    if (e.key === " " && !this.typeBuf) return;
    e.preventDefault();
    clearTimeout(this.typeTimer);
    this.typeTimer = window.setTimeout(() => (this.typeBuf = ""), 800);
    const ch = e.key.toLowerCase();
    // repeating one letter cycles through matches
    const cycling = this.typeBuf.length > 0 && [...this.typeBuf].every((c) => c === ch);
    this.typeBuf = cycling ? ch : this.typeBuf + ch;
    const q = this.typeBuf;
    const rows = this.derived.rows;
    const n = rows.length;
    if (!n) return;
    const from = this.focusedIndex();
    const start = cycling || from < 0 ? from + 1 : from;
    for (let k = 0; k < n; k++) {
      const i = (Math.max(0, start) + k) % n;
      const r = rows[i];
      if (!isHeader(r) && r.name.toLowerCase().startsWith(q)) {
        this.focusTo(i, "replace");
        return;
      }
    }
  }
}

/** First path segment of `child` below `parent`. */
function childName(child: string, parent: string): string | undefined {
  const rest = child.slice(parent.replace(/[\\/]+$/, "").length).replace(/^[\\/]+/, "");
  const seg = rest.split(/[\\/]/)[0];
  return seg || undefined;
}

/** True when some other module (viewer, AI organizer, tools) shows an overlay over the app. */
function externalOverlayOpen(): boolean {
  for (const c of Array.from(document.body.children)) {
    if (c.id === "app" || c.tagName === "SCRIPT" || c.tagName === "TEXTAREA") continue;
    if (c.getAttribute("aria-hidden") === "true") continue; // e.g. the icon sprite holder
    if (c.classList.contains("toast-host") || c.classList.contains("drag-ghost") || c.classList.contains("menu")) continue;
    const r = c.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
  }
  return false;
}

/** A synthetic Entry for a folder path (Properties of the current folder, sidebar items). */
function folderEntry(path: string): Entry {
  return { name: titleFor(path), path, isDir: true, size: 0, modified: 0, ext: "", hidden: false };
}
