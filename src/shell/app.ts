// The explorer controller: owns tabs, the active listing and all user actions.

import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, type DirChangedEvent, type Entry, type FileOpResult, type NewTemplate, type Place } from "../api";
import { extsOf, kindOf } from "../kinds";
import { createPreviewPane, type PreviewPane } from "../media/preview";
import { openViewer } from "../media/viewer";
import { openOrganizer, undoLastSort } from "../ai/organizer";
import { openAskAi, openBatchRename, openDiskUsage, openDuplicates, openZipViewer } from "../tools";
import { copyText, el, errMsg, fl, formatSize, toast } from "../ui/common";
import { entryIcon, setIconSet, shellIcon } from "../ui/icons";
import { closeMenu, menuOpen, showMenu, type MenuAction, type MenuItem } from "./contextmenu";
import { DetailsPane } from "./detailspane";
import { confirmDialog, dialogOpen } from "./dialogs";
import { trackDrag, type DropEffect, type DropTarget } from "./dnd";
import { listenExternalDrops, startNativeDrag } from "./dragout";
import { FileList } from "./filelist";
import { FolderSizes } from "./foldersizes";
import { openPalette, type Command } from "./palette";
import { showProperties } from "./properties";
import { installKeys, type Binding } from "./keys";
import { Ops } from "./ops";
import { openOptions } from "./options";
import { Pages, placeEntry } from "./pages";
import { basename, crumbs, dirname, isInside, isPage, isServer, PAGES, pathKey, samePath, setDriveNames, titleFor } from "./paths";
import { Sidebar, type QuickItem } from "./sidebar";
import { compareNames, derive, GROUP_LABEL, grouper, searchSpec, isHeader, SORT_LABEL, sortInPlace, type Derived, type GroupBy, type Row, type SizeOf, type SortKey } from "./sort";
import { folderView, loadRecent, loadSettings, loadTabs, makeTab, pushHistory, pushRecent, resetFolderViews, saveSettings, saveTabs, setFolderView, type FolderView, type Settings, type Tab } from "./state";
import { load as loadStored, save as saveStored } from "./store";
import { placeIcon, TabStrip, tabTitle } from "./tabs";
import { Toolbar, type CommandId } from "./toolbar";
import { displayName, loadTypeNames, setShowExt } from "./types";
import { COLS, DENSITY_LABEL, PICKABLE, ROW_HEIGHTS, VIEWS, ZOOM, type ColId, type ViewMode } from "./views";

const VIEWER_KINDS = new Set(["video", "audio", "image", "text", "code"]);
/** Files the in-app viewer can show (PDFs use WebView2's built-in PDF viewer). */
const inViewer = (e: Entry) => !e.isDir && (VIEWER_KINDS.has(kindOf(e.ext)) || e.ext === "pdf");
const ARCHIVES = new Set(["zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "zst"]);
const ROTATABLE = new Set(["jpg", "jpeg", "png", "bmp", "gif", "tif", "tiff"]);
const RUNNABLE = new Set(["exe", "msi", "bat", "cmd", "ps1"]);
const PREVIEW_DEBOUNCE = 120;
const LOADING_DELAY = 150;
const EMPTY: Derived = { rows: [], visible: [], matched: [] };
/** Quiet re-list after a "dir-changed" event (the backend already debounces too). */
const WATCH_DEBOUNCE = 250;
/** Re-sort by size once folder sizes stop arriving for this long. */
const RESORT_DELAY = 700;
const ASK_AI_MAX = 2000;
const ADDR_MAX = 25;

/** Shortcut labels shared by menus and the command palette. */
const KEY = {
  back: "Alt+←", forward: "Alt+→", up: "Alt+↑", refresh: "F5", newTab: "Ctrl+T", closeTab: "Ctrl+W", newWindow: "Ctrl+N",
  newFolder: "Ctrl+Shift+N", preview: "Alt+P", details: "Alt+Shift+P", zoomIn: "Ctrl+=",
  zoomOut: "Ctrl+-", zoomReset: "Ctrl+0", aiSort: "Ctrl+Shift+A", askAi: "Ctrl+Shift+Q", rename: "F2",
  terminal: "Ctrl+`", vscode: "Ctrl+Shift+E", properties: "Alt+Enter", palette: "Ctrl+K", selectAll: "Ctrl+A",
  address: "Ctrl+L", filter: "Ctrl+F", copyPath: "Ctrl+Shift+C", quickLook: "Space", undo: "Ctrl+Z", redo: "Ctrl+Y",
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
  /** Start renaming the focused item. */
  edit?: boolean;
}

export class App {
  private settings: Settings = loadSettings();
  private tabs: Tab[] = [];
  private active!: Tab;
  private home = "C:\\";
  private places: Place[] = [];
  private templates: NewTemplate[] = [];
  /** Opened by "new window" / with a folder argument: never touches the saved tabs. */
  private secondary = false;

  // active listing (only the active tab holds one)
  private entries: Entry[] = [];
  private sortedAs = "";
  private derived: Derived = EMPTY;
  private loadError: string | null = null;
  private loading = false;
  private navSeq = 0;
  private unvisited = new Set<number>();
  private searchTruncated = false;
  /** How the active folder is shown (remembered per folder). */
  private view: ViewMode = "details";
  private iconPx = 96;

  private clip: Clip | null = null;
  private dropKey: string | null = null;
  private pendingCollapse: string | null = null;
  private focusRow = -1;
  private marqueeBase: Set<string> | null = null;
  private addrHistory: string[] = loadStored<string[]>("addr", []);

  private ops: Ops;
  private list: FileList;
  private pages: Pages;
  private toolbar: Toolbar;
  private sidebar: Sidebar;
  private tabStrip: TabStrip;
  private preview: PreviewPane;
  private details: DetailsPane;
  private previewHost: HTMLElement;
  private detailsHost: HTMLElement;
  private previewTimer = 0;
  private previewEntry: Entry | null = null;
  private statusLeft: HTMLElement;
  private statusRight: HTMLElement;
  private viewDetailsBtn: HTMLButtonElement;
  private viewIconsBtn: HTMLButtonElement;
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
    setIconSet(this.settings.iconSet);
    setShowExt(this.settings.showExt);
    this.ops = new Ops(() => this.refresh());
    this.list = new FileList({
      isSelected: (e) => this.active.selection.has(this.keyOf(e)),
      isFocused: (e) => this.active.focus === this.keyOf(e),
      isCut: (e) => !!this.clip && this.clip.mode === "cut" && this.clip.keys.has(pathKey(e.path)),
      isDropTarget: (e) => this.dropKey !== null && this.dropKey === pathKey(e.path),
      onPointerDown: (i, ev, onName) => this.onListPointerDown(i, ev, onName),
      onOpen: (i) => {
        if (!this.settings.singleClick) this.openRow(i);
      },
      onMiddle: (i) => {
        const e = this.entryAt(i);
        if (e?.isDir) this.newTab(e.path, false);
      },
      onContext: (i, ev) => this.onListContext(i, ev),
      onCheck: (i) => {
        const e = this.entryAt(i);
        if (!e) return;
        this.toggleKey(this.keyOf(e));
        this.list.focus();
      },
      onCheckAll: () => (this.active.selection.size >= this.derived.visible.length ? this.clearSelection() : this.selectAll()),
      onToggleGroup: (h) => {
        const c = this.active.collapsed;
        if (c.has(h.id)) c.delete(h.id);
        else c.add(h.id);
        this.applyView();
      },
      onGroupClick: (h) => {
        const rows = this.derived.rows;
        const at = rows.indexOf(h);
        const s = new Set<string>();
        for (let i = at + 1; i < rows.length; i++) {
          const r = rows[i];
          if (isHeader(r)) break;
          s.add(this.keyOf(r));
        }
        this.list.focus();
        this.active.selection = s;
        this.selectionChanged();
      },
      onSort: (key) => this.setSort(key, this.active.sortKey === key ? !this.active.sortAsc : !["modified", "size", "created", "accessed", "deleted"].includes(key)),
      onColFilter: (col, anchor) => this.showColFilter(col, anchor),
      colFiltered: (col) => !!COLS[col]?.filter && this.active?.colFilter.has(COLS[col].filter!),
      onHeaderMenu: (ev) => this.showColumnMenu(ev),
      onColumns: (cols) => this.setColumns(cols),
      folderSizeText: (e) => (this.settings.folderSizes ? this.sizes.text(e.path) : ""),
      onVisibleChange: () => this.requestFolderSizes(),
      onZoom: (d) => this.zoom(d),
      onMarquee: (rows, phase, ev) => this.onMarquee(rows, phase, ev),
    });

    this.pages = new Pages({
      open: (e) => this.openEntry(e),
      openInNewTab: (p) => this.newTab(p, false),
      context: (e, pinned, ev) => this.showItemMenu([e], ev, pinned),
      selected: () => this.selectionChanged(),
      focusable: () => {},
    });

    this.toolbar = new Toolbar({
      back: () => this.back(),
      forward: () => this.forward(),
      up: () => this.up(),
      refresh: () => this.refresh(),
      history: (a) => this.showHistoryMenu(a),
      navigate: (p) => this.navigate(p),
      go: (t) => void this.go(t),
      crumbMiddle: (p) => this.newTab(p, false),
      crumbMenu: (p) => this.crumbMenu(p),
      addressHistory: () => this.addrHistory,
      filterChanged: (t) => this.setFilter(t),
      filterSubmit: (deep) => this.filterSubmit(deep),
      filterEscape: () => this.filterEscape(),
      newMenu: (a) => void this.newMenuItems().then((items) => showMenu(items, a)),
      command: (id) => this.command(id),
      sortMenu: (a) => showMenu(this.sortItems(), a),
      viewMenu: (a) => showMenu(this.viewItems(), a),
      overflow: (a) => this.showOverflow(a),
      togglePane: () => this.setPane(this.settings.pane === "off" ? this.settings.lastPane : "off"),
      aiSort: () => this.aiSort(),
      focusList: () => this.focusContent(),
    });

    this.sidebar = new Sidebar({
      open: (p) => this.navigate(p),
      openInNewTab: (p) => this.newTab(p, false),
      showHidden: () => this.settings.showHidden,
      context: (p, pin, ev) => this.showNavMenu(p, pin, ev),
      recentToggled: (open) => {
        this.settings.recentOpen = open;
        this.persistSettings();
      },
    });

    this.tabStrip = new TabStrip({
      onActivate: (t) => this.activate(t),
      onClose: (t) => this.closeTab(t),
      onNew: () => this.newTab(this.settings.openTo, true),
      onMove: (t, to) => {
        const from = this.tabs.indexOf(t);
        if (from < 0) return;
        this.tabs.splice(from, 1);
        this.tabs.splice(to, 0, t);
        this.renderChrome();
        this.persistTabs();
      },
      onContext: (t, ev) => this.showTabMenu(t, ev),
    });

    this.banner = el("div", { class: "search-banner" });
    const content = el("section", { class: "content" }, this.banner, this.pages.el, this.list.el);
    this.previewHost = el("div", { class: "preview-body" });
    this.detailsHost = el("div", { class: "details-body" });
    const previewResizer = el("div", { class: "resizer preview-resizer", title: "Drag to resize" });
    const preview = el("aside", { class: "preview" }, this.previewHost, this.detailsHost);
    const sidebarResizer = el("div", { class: "resizer sidebar-resizer" });
    this.main = el("main", { class: "main" }, this.sidebar.el, sidebarResizer, content, previewResizer, preview);
    this.statusLeft = el("div", { class: "status-left" });
    this.statusRight = el("div", { class: "status-right" });
    this.viewDetailsBtn = el("button", { class: "status-btn", title: "Displays information about each item in the window. (Ctrl+Shift+6)", "aria-label": "Details view", tabindex: -1 }, fl("\uE8BC"));
    this.viewIconsBtn = el("button", { class: "status-btn", title: "Displays items by using large thumbnails. (Ctrl+Shift+2)", "aria-label": "Large icons", tabindex: -1 }, fl("\uE739"));
    this.viewDetailsBtn.addEventListener("click", () => this.setView("details"));
    this.viewIconsBtn.addEventListener("click", () => this.setView("icons", 96));
    const status = el("footer", { class: "statusbar" }, this.statusLeft, this.statusRight, this.viewDetailsBtn, this.viewIconsBtn);
    root.append(this.tabStrip.el, this.toolbar.el, this.main, status);

    this.preview = createPreviewPane(this.previewHost);
    this.preview.show(null);
    this.details = new DetailsPane(this.detailsHost, {
      share: (sel) => this.share(sel),
      properties: (sel) => this.showProps(sel),
    });
    this.makeResizer(previewResizer, -1, () => this.settings.previewW, (w) => (this.settings.previewW = w), 220, 900);
    this.makeResizer(sidebarResizer, 1, () => this.settings.sidebarW, (w) => (this.settings.sidebarW = w), 100, 500);
    this.applyLayout();
    this.sidebar.setRecent(this.recent, this.settings.recentOpen);

    this.installKeys();
    window.addEventListener("contextmenu", (e) => {
      if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) e.preventDefault();
    });
    window.addEventListener("dragstart", (e) => e.preventDefault());
    window.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    // mouse back / forward buttons
    window.addEventListener("mouseup", (e) => {
      if (e.button === 3) this.back();
      else if (e.button === 4) this.forward();
      else return;
      e.preventDefault();
    });
    window.addEventListener("focus", () => void this.syncClip());
  }

  async start(): Promise<void> {
    // live refresh: the backend watches one folder at a time (see load / watch)
    listen<DirChangedEvent>("dir-changed", (ev) => this.onDirChanged(ev.payload?.path ?? "")).catch(() => {
      /* no watcher support: manual refresh still works */
    });
    this.listenForeignDrops();
    await this.loadPlaces();

    const arg = await api.startupPath().catch(() => null);
    const saved = arg || !this.settings.restoreTabs ? { active: 0, tabs: [] } : loadTabs();
    this.secondary = !!arg;
    let select: string | undefined;
    let first = arg ?? this.settings.openTo;
    if (arg && !isPage(arg)) {
      // a file argument opens its folder with the file selected
      const r = await api.resolveInput(arg, "").catch(() => null);
      first = r?.path ?? this.settings.openTo;
      if (r?.file) select = basename(r.file);
    }
    this.tabs = saved.tabs.length ? saved.tabs.map((t) => makeTab(t.path)) : [makeTab(first)];
    const idx = Math.min(Math.max(0, saved.active), this.tabs.length - 1);
    this.active = this.tabs[idx];
    for (const t of this.tabs) this.unvisited.add(t.id);
    void this.refreshQuick();
    void this.syncClip();
    this.renderChrome();
    await this.load({ focusKey: select });
    this.focusContent();
    api.newTemplates().then((t) => (this.templates = t), () => {});
  }

  private async loadPlaces(): Promise<void> {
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
    setDriveNames(this.places.filter((p) => p.kind === "drive"));
    this.sidebar.setPlaces(this.places);
  }

  /** Quick access entries of the navigation pane (Windows' own list plus this app's pins). */
  private async refreshQuick(): Promise<void> {
    let items: QuickItem[] = [];
    try {
      items = (await api.homeItems()).filter((h) => h.entry.isDir).map((h) => ({ path: h.entry.path, name: h.entry.name, pin: h.pinned ? "win" : "" }));
    } catch {
      /* fall back below */
    }
    if (!items.length) {
      items = this.places.filter((p) => p.kind !== "drive" && p.kind !== "home").map((p) => ({ path: p.path, name: p.name, pin: "" }));
    }
    const have = new Set(items.map((i) => pathKey(i.path)));
    for (const p of this.settings.pinned) if (!have.has(pathKey(p))) items.push({ path: p, name: titleFor(p), pin: "app" });
    this.sidebar.setQuick(items);
  }

  // ================================================================ helpers

  private keyOf(e: Entry): string {
    return this.active.search || isPage(this.active.path) ? e.path : e.name;
  }

  private entryAt(i: number): Entry | null {
    const r: Row | undefined = this.derived.rows[i];
    return r && !isHeader(r) ? r : null;
  }

  private get inSearch(): boolean {
    return this.active.search !== null;
  }
  /** Home / This PC: drawn by `pages`, not the list. */
  private get onPage(): boolean {
    return !this.inSearch && (this.active.path === "home:" || this.active.path === "thispc:");
  }
  private get inBin(): boolean {
    return !this.inSearch && this.active.path === "recycle:";
  }
  /** A real folder that can receive new files. */
  private get writable(): boolean {
    return !this.inSearch && !isPage(this.active.path) && !isServer(this.active.path) && !this.loadError;
  }

  private focusContent(): void {
    if (this.onPage) this.pages.focus();
    else this.list.focus();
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
    if (this.onPage) return this.pages.selected;
    const i = this.focusedIndex();
    return i >= 0 ? (this.derived.rows[i] as Entry) : null;
  }

  /** Selected entries in display order (filter-matching only). */
  selectedEntries(): Entry[] {
    if (this.onPage) return this.pages.selected ? [this.pages.selected] : [];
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
    if (!this.secondary) saveTabs(this.tabs, this.active);
  }

  // ================================================================ loading

  private async list_(tab: Tab): Promise<Entry[]> {
    const path = tab.path;
    switch (path) {
      case "recycle:":
        return (await api.recycleList()).map((r) => ({ ...r.entry, original: r.original, deleted: r.deleted }));
      case "network:":
        return api.shellList("shell:NetworkPlacesFolder");
      case "gallery:": {
        const roots = this.places.filter((p) => p.kind === "pictures").map((p) => p.path);
        const exts = [...extsOf("image").filter((x) => x !== "svg" && x !== "ico" && x !== "psd"), "mp4", "mov", "m4v"];
        return (await Promise.all(roots.map((r) => api.searchNames(r, "", exts, false, 10_000).catch((): Entry[] => [])))).flat();
      }
    }
    if (isServer(path)) return api.shellList(path);
    const listing = await api.listDir(path, this.settings.showHidden, this.settings.showSystem);
    if (tab === this.active && listing.path && listing.path !== tab.path && path === tab.path) {
      tab.path = listing.path; // backend's canonical form
      this.persistTabs();
    }
    return listing.entries;
  }

  private async load(opts: LoadOpts = {}): Promise<void> {
    const tab = this.active;
    // restored tabs fall back to home if their folder is gone (first load only)
    const fallbackHome = this.unvisited.delete(tab.id);
    const seq = ++this.navSeq;
    this.loading = true;
    this.loadError = null;
    this.sizes.cancel();
    clearTimeout(this.resortTimer);
    this.list.cancelEdit();
    this.list.el.style.display = this.onPage ? "none" : "";
    this.pages.el.style.display = this.onPage ? "" : "none";
    if (!this.inSearch) this.applyFolderView();
    this.renderChrome();
    this.showPreview(null);

    if (this.onPage) {
      this.unwatch();
      this.entries = [];
      this.derived = EMPTY;
      this.list.setRows([], 0);
      this.list.setOverlay(null);
      if (this.active.path === "thispc:") await this.loadPlaces();
      await this.pages.show(tab.path, this.places, { recentFiles: this.settings.showRecentFiles, pinned: this.settings.pinned });
      if (seq !== this.navSeq) return;
      this.loading = false;
      this.renderChrome();
      this.selectionChanged();
      return;
    }
    this.pages.clear();

    const loaderTimer = window.setTimeout(() => {
      if (seq === this.navSeq && this.loading) this.list.setOverlay(this.loaderNode());
    }, LOADING_DELAY);

    try {
      let entries: Entry[];
      if (tab.search) {
        const spec = searchSpec(tab.search.query);
        const roots = isPage(tab.search.root) ? this.searchRoots(tab.search.root) : [tab.search.root];
        entries = (await Promise.all(roots.map((r) => api.searchNames(r, spec.text, spec.exts, spec.dirsOnly)))).flat();
        if (seq !== this.navSeq) return;
        this.searchTruncated = entries.length >= 2000;
        if (spec.pred) entries = entries.filter(spec.pred);
        this.unwatch();
      } else {
        entries = await this.list_(tab);
        if (seq !== this.navSeq) return; // a newer navigation won
        if (isPage(tab.path) || isServer(tab.path)) this.unwatch();
        else {
          this.watch(tab.path);
          this.noteRecent(tab.path);
        }
      }
      await loadTypeNames(entries);
      if (seq !== this.navSeq) return;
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
      if (opts.edit) void this.rename();
    } catch (e) {
      if (seq !== this.navSeq) return;
      this.loading = false;
      if (fallbackHome && !tab.search && tab.path !== "home:") {
        // restored tab whose folder vanished
        tab.path = "home:";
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
      this.selectionChanged();
    } finally {
      clearTimeout(loaderTimer);
    }
  }

  private searchRoots(page: string): string[] {
    if (page === "thispc:") return this.places.filter((p) => p.kind === "drive").map((p) => p.path);
    if (page === "gallery:") return this.places.filter((p) => p.kind === "pictures").map((p) => p.path);
    return [this.home];
  }

  /** Re-sorts (only when the sort changed) and re-derives display rows. */
  private applyView(scrollTop?: number): void {
    const tab = this.active;
    const sortSig = `${tab.sortKey}:${tab.sortAsc}`;
    if (this.sortedAs !== sortSig) {
      sortInPlace(this.entries, tab.sortKey, tab.sortAsc, this.sizeOf());
      this.sortedAs = sortSig;
    }
    this.derived = derive(this.entries, tab.groupBy, tab.search ? "" : tab.filter, tab.collapsed, tab.groupDesc, this.colPredicate());
    this.focusRow = -1;
    this.list.setSort(tab.sortKey, tab.sortAsc);
    this.list.setRows(this.derived.rows, scrollTop);
    if (!this.loading && !this.loadError && !this.onPage) {
      if (!this.entries.length) this.list.setOverlay(this.emptyNode(tab.search ? "No items match your search." : this.inBin ? "Recycle Bin is empty." : "This folder is empty."));
      else if (!this.derived.rows.length) this.list.setOverlay(this.emptyNode("No items match your search."));
      else this.list.setOverlay(null);
    }
    this.selectionChanged();
  }

  private colPredicate(): ((e: Entry) => boolean) | null {
    const f = this.active.colFilter;
    if (!f.size) return null;
    const preds = [...f].map(([by, allowed]) => {
      const g = grouper(by as Exclude<GroupBy, "none">, this.entries);
      return (e: Entry) => allowed.has(g.labels[g.of(e)]);
    });
    return (e) => preds.every((p) => p(e));
  }

  private loaderNode(): HTMLElement {
    return el("div", { class: "state loading" }, el("div", { class: "spinner" }), el("div", {}, this.inSearch ? "Searching…" : "Working on it…"));
  }

  private emptyNode(msg: string): HTMLElement {
    return el("div", { class: "state empty" }, el("div", { class: "state-msg" }, msg));
  }

  private errorNode(msg: string): HTMLElement {
    const retry = el("button", { class: "btn primary" }, "Try again");
    retry.addEventListener("click", () => this.refresh());
    const up = el("button", { class: "btn" }, "Go up");
    up.addEventListener("click", () => this.up());
    const home = el("button", { class: "btn" }, "Home");
    home.addEventListener("click", () => this.navigate("home:"));
    const denied = /denied|permission|os error 5\b/i.test(msg);
    return el(
      "div",
      { class: "state error" },
      el("div", { class: "state-icon" }, fl(denied ? "\uE72E" : "\uE7BA")),
      el("div", { class: "state-title" }, denied ? "You don't have permission to access this folder" : "Location is not available"),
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
    this.sidebar.refresh(path);
    clearTimeout(this.dirTimer);
    this.dirTimer = window.setTimeout(() => void this.quietReload(), WATCH_DEBOUNCE);
  }

  /**
   * Re-lists the active folder in place: keeps scroll, selection, focus and the preview;
   * no loading overlay. Any user navigation (navSeq) wins over a quiet reload.
   */
  private async quietReload(): Promise<void> {
    const tab = this.active;
    if (tab.search || this.loadError || this.onPage) return;
    if (this.loading || dialogOpen() || this.list.editing) {
      clearTimeout(this.dirTimer);
      this.dirTimer = window.setTimeout(() => void this.quietReload(), 500);
      return;
    }
    const seq = this.navSeq;
    const qs = ++this.quietSeq;
    const path = tab.path;
    let entries: Entry[];
    try {
      entries = await this.list_(tab);
      await loadTypeNames(entries);
    } catch {
      return; // the next real navigation / refresh will show the error
    }
    if (seq !== this.navSeq || qs !== this.quietSeq || this.loading || this.list.editing || tab !== this.active || tab.search || !samePath(path, tab.path)) return;
    if (tab.selection.size) {
      const kept = new Set<string>();
      for (const e of entries) if (tab.selection.has(this.keyOf(e))) kept.add(this.keyOf(e));
      tab.selection = kept;
    }
    // same file, unchanged: keep the preview pane (and any playing media) as is
    const pe = this.previewEntry;
    if (pe) {
      const ne = entries.find((e) => e.path === pe.path);
      if (ne && ne.size === pe.size && ne.modified === pe.modified) this.previewEntry = ne;
    }
    this.entries = entries;
    this.sortedAs = "";
    this.applyView(this.list.scrollTop);
    if (tab.focus !== null && this.focusedIndex() < 0) tab.focus = null;
    this.scheduleStatus();
  }

  // ================================================================ folder sizes

  private sizeOf(): SizeOf | undefined {
    if (!this.settings.folderSizes) return undefined;
    return (e) => (e.isDir ? this.sizes.bytes(e.path) : e.size);
  }

  private requestFolderSizes(): void {
    if (!this.settings.folderSizes || this.loading || this.onPage) return;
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
    this.applySettings({ folderSizes: !this.settings.folderSizes });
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

  /** Text from the address bar: a path, page name, %VAR%, shell: name, URL or command. */
  private async go(text: string): Promise<void> {
    const page = Object.keys(PAGES).find((p) => p === text.toLowerCase() || PAGES[p].toLowerCase() === text.trim().toLowerCase());
    const special: Record<string, string> = {
      "shell:recyclebinfolder": "recycle:", "shell:mycomputerfolder": "thispc:", "shell:networkplacesfolder": "network:",
    };
    const to = page ?? special[text.trim().toLowerCase()];
    if (to) {
      this.navigate(to);
      return;
    }
    if (isServer(text.trim())) {
      this.noteAddress(text.trim());
      this.navigate(text.trim().replace(/\\+$/, ""));
      return;
    }
    try {
      const r = await api.resolveInput(text, isPage(this.active.path) ? "" : this.currentDir());
      this.noteAddress(text);
      if (r.file) this.openExternal(r.file);
      else if (r.path) this.navigate(r.path);
    } catch (e) {
      toast(errMsg(e), "error", 5000);
    }
  }

  private noteAddress(text: string): void {
    this.addrHistory = [text, ...this.addrHistory.filter((a) => a.toLowerCase() !== text.toLowerCase())].slice(0, ADDR_MAX);
    saveStored("addr", this.addrHistory);
  }

  private goTo(path: string, focusKey?: string): void {
    const tab = this.active;
    tab.path = path;
    tab.search = null;
    tab.selection = new Set();
    tab.focus = tab.anchor = null;
    tab.filter = "";
    tab.colFilter = new Map();
    tab.collapsed = new Set();
    tab.scrollTop = 0;
    this.releaseListing();
    this.toolbar.setFilter("");
    this.persistTabs();
    void this.load({ focusKey }).then(() => {
      if (document.activeElement === document.body) this.focusContent();
    });
  }

  private releaseListing(): void {
    this.entries = [];
    this.derived = EMPTY;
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

  /** Parent of the current location: drives lead to This PC. */
  private upPath(): string | null {
    const p = this.active.path;
    if (p === "home:") return null;
    if (p === "thispc:" || p === "gallery:" || p === "recycle:" || p === "network:") return "home:";
    const list = crumbs(p);
    return list.length > 1 ? list[list.length - 2].path : "thispc:";
  }

  up(): void {
    const tab = this.active;
    if (tab.search) {
      this.exitSearch();
      return;
    }
    const parent = this.upPath();
    if (!parent || samePath(parent, tab.path)) return;
    this.navigate(parent, isPage(parent) ? undefined : basename(tab.path));
  }

  refresh(): void {
    void this.load({ scrollTop: this.list.scrollTop });
    if (this.onPage) void this.refreshQuick();
  }

  private showHistoryMenu(anchor: HTMLElement): void {
    const tab = this.active;
    const item = (p: string, n: number): MenuItem => ({
      label: titleFor(p),
      node: () => placeIcon(p),
      checked: n === 0 ? true : undefined,
      action: () => {
        for (let i = 0; i < Math.abs(n); i++) {
          if (n < 0) {
            const prev = tab.back.pop();
            if (prev !== undefined) (pushHistory(tab.fwd, tab.path), (tab.path = prev));
          } else {
            const next = tab.fwd.pop();
            if (next !== undefined) (pushHistory(tab.back, tab.path), (tab.path = next));
          }
        }
        if (n) this.goTo(tab.path);
      },
    });
    showMenu(
      [
        ...tab.fwd.slice(0).map((p, i) => item(p, tab.fwd.length - i)),
        item(tab.path, 0),
        ...tab.back.slice(-12).reverse().map((p, i) => item(p, -(i + 1))),
      ],
      anchor,
    );
  }

  private async crumbMenu(path: string): Promise<MenuItem[]> {
    const item = (p: string, label = titleFor(p)): MenuItem => ({ label, node: () => placeIcon(p), action: () => this.navigate(p) });
    const drives = this.places.filter((p) => p.kind === "drive");
    if (path === "") return [item("home:"), item("gallery:"), "sep", item("thispc:"), item("network:"), item("recycle:"), "sep", ...this.places.filter((p) => p.kind !== "drive").map((p) => item(p.path, p.name))];
    if (path === "thispc:") return drives.map((p) => item(p.path, p.name));
    try {
      const list = path === "network:" ? await api.shellList("shell:NetworkPlacesFolder") : isServer(path) ? await api.shellList(path) : (await api.listDir(path, this.settings.showHidden, this.settings.showSystem)).entries;
      const dirs = list.filter((e) => e.isDir).sort((a, b) => compareNames(a.name, b.name));
      return dirs.length ? dirs.slice(0, 300).map((e) => ({ label: e.name, node: () => entryIcon(e), action: () => this.navigate(e.path) })) : [{ label: "(Empty)", disabled: true }];
    } catch (e) {
      return [{ label: errMsg(e), disabled: true }];
    }
  }

  // ================================================================ tabs

  newTab(path: string, activate: boolean): void {
    const t = makeTab(path);
    // Explorer opens new tabs at the end
    this.tabs.push(t);
    if (activate) this.activate(t);
    else {
      this.renderChrome();
      this.persistTabs();
    }
  }

  activate(t: Tab): void {
    if (t === this.active) return;
    this.active.scrollTop = this.list.scrollTop;
    this.releaseListing();
    this.active = t;
    this.toolbar.setFilter(t.search ? t.search.query : t.filter);
    this.persistTabs();
    void this.load({ scrollTop: t.scrollTop }).then(() => this.focusContent());
  }

  closeTab(t: Tab): void {
    const i = this.tabs.indexOf(t);
    if (i < 0) return;
    if (this.tabs.length === 1) {
      // closing the last tab closes the window, like Explorer
      void getCurrentWindow().close();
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

  private closeTabs(list: Tab[]): void {
    for (const t of list) if (t !== this.active) this.tabs.splice(this.tabs.indexOf(t), 1);
    if (list.includes(this.active)) this.closeTab(this.active);
    this.renderChrome();
    this.persistTabs();
  }

  private showTabMenu(t: Tab, ev: MouseEvent): void {
    const i = this.tabs.indexOf(t);
    const keep = (list: Tab[]) => {
      if (list.includes(this.active)) this.activate(t);
      this.closeTabs(list);
    };
    showMenu(
      [
        { label: "Close tab", icon: "\uE8BB", shortcut: KEY.closeTab, action: () => this.closeTab(t) },
        { label: "Close other tabs", disabled: this.tabs.length < 2, action: () => keep(this.tabs.filter((x) => x !== t)) },
        { label: "Close tabs to the right", disabled: i === this.tabs.length - 1, action: () => keep(this.tabs.slice(i + 1)) },
        "sep",
        { label: "Duplicate tab", icon: "\uE8C8", action: () => this.newTab(t.path, true) },
        { label: "Open in new window", icon: "\uE8A7", action: () => this.newWindow(t.path) },
      ],
      { x: ev.clientX, y: ev.clientY },
    );
  }

  private cycleTab(d: 1 | -1): void {
    const i = this.tabs.indexOf(this.active);
    this.activate(this.tabs[(i + d + this.tabs.length) % this.tabs.length]);
  }

  private newWindow(path: string): void {
    api.newWindow(path).catch((e) => toast(`Couldn't open a window: ${errMsg(e)}`, "error"));
  }

  // ================================================================ chrome

  private renderChrome(): void {
    const tab = this.active;
    this.tabStrip.render(this.tabs, tab);
    const searchLabel = tab.search ? `Search results in` : null;
    this.toolbar.setPath(tab.search ? tab.search.root : tab.path, searchLabel);
    const up = tab.search ? tab.search.root : this.upPath();
    this.toolbar.setNav(tab.back.length > 0 || tab.search !== null, tab.fwd.length > 0, !!up, up ? titleFor(up) : "");
    this.toolbar.setSearchMode(tab.search !== null);
    this.toolbar.setPane(this.settings.pane, this.settings.lastPane);
    this.sidebar.setCurrent(tab.search ? "" : tab.path, this.settings.expandToFolder);
    this.pushListView();
    const where = this.settings.fullPathTitle && !tab.search && !isPage(tab.path) ? tab.path : tabTitle(tab);
    document.title = `${where} - Lumen Explorer`;
    getCurrentWindow().setTitle(document.title).catch(() => {});

    if (tab.search) {
      const n = this.entries.length;
      this.banner.replaceChildren(
        el("span", { class: "sb-n" }, this.loading ? `Searching ${titleFor(tab.search.root)}…` : `${n.toLocaleString()} result${n === 1 ? "" : "s"}${this.searchTruncated ? " (limit reached)" : ""}`),
      );
      this.banner.classList.add("on");
    } else {
      this.banner.classList.remove("on");
    }
  }

  /** Sends view mode, columns and row height to the list. */
  private pushListView(): void {
    const s = this.settings;
    this.list.setView({
      mode: this.view,
      iconPx: this.iconPx,
      thumbs: s.thumbs && !this.inBin,
      columns: this.columnsNow(),
      checks: s.checkboxes,
      rowH: ROW_HEIGHTS[s.density],
    });
    this.viewDetailsBtn.classList.toggle("on", this.view === "details");
    this.viewIconsBtn.classList.toggle("on", this.view === "icons" && this.iconPx === 96);
  }

  private columnsNow(): ColId[] {
    if (this.inSearch || this.active.path === "gallery:") return ["name", "folder", "modified", "type", "size"];
    if (this.inBin) return ["name", "original", "deleted", "size", "type", "modified"];
    return this.settings.columns;
  }

  private setColumns(cols: ColId[]): void {
    if (this.inSearch || this.inBin || this.active.path === "gallery:") return;
    this.settings.columns = cols;
    this.persistSettings();
    this.pushListView();
  }

  private applyLayout(): void {
    const s = this.main.style;
    s.setProperty("--sidebar-w", this.settings.sidebarW + "px");
    s.setProperty("--preview-w", this.settings.previewW + "px");
    this.main.classList.toggle("no-preview", this.settings.pane === "off");
    this.main.classList.toggle("no-nav", !this.settings.navOn);
    this.previewHost.style.display = this.settings.pane === "preview" ? "" : "none";
    this.detailsHost.style.display = this.settings.pane === "details" ? "" : "none";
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
    const total = this.onPage ? this.pages.count : this.entries.length;
    const shown = this.onPage ? total : this.derived.matched.length;
    const parts: string[] = [];
    if (this.loadError) parts.push("");
    else if (shown !== total) parts.push(`${shown.toLocaleString()} of ${total.toLocaleString()} items`);
    else parts.push(`${total.toLocaleString()} item${total === 1 ? "" : "s"}`);
    const sel = this.selectedEntries();
    if (sel.length) {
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
          } else partial = true; // folder of unknown size
        }
      }
      // Explorer shows no size as soon as a folder is selected; we do when it is known
      const size = sized && !(partial && sized < sel.length) ? `  ${partial ? "≥ " : ""}${formatSize(bytes)}` : "";
      parts.push(`${sel.length.toLocaleString()} item${sel.length === 1 ? "" : "s"} selected${size}`);
    }
    this.statusLeft.replaceChildren(...parts.filter(Boolean).map((p) => el("span", { class: "status-part" }, p)));
    const right: string[] = [];
    if (tab.filter && !tab.search) right.push(`Filter: ${tab.filter}`);
    if (tab.colFilter.size) right.push("Column filter on");
    this.statusRight.textContent = right.join("  ·  ");
  }

  // ================================================================ selection

  private selectionChanged(): void {
    if (!this.onPage) this.list.refreshClasses();
    this.scheduleStatus();
    this.syncPreview();
    this.syncCommands();
  }

  /** Enables / disables the command bar and fills its context commands. */
  private syncCommands(): void {
    const sel = this.selectedEntries();
    const n = sel.length;
    const bin = this.inBin;
    const isDrive = n === 1 && /^[a-z]:\\?$/i.test(sel[0].path);
    const t = this.toolbar;
    t.setEnabled("new", this.writable);
    t.setEnabled("cut", n > 0 && !isDrive);
    t.setEnabled("copy", n > 0 && !bin && !isDrive);
    t.setEnabled("paste", !!this.clip && this.writable);
    t.setEnabled("rename", n > 0 && !bin && !this.onPage);
    t.setEnabled("share", n > 0 && !bin && sel.every((e) => !e.isDir));
    t.setEnabled("delete", n > 0 && !isDrive);
    t.setAiEnabled(!this.inSearch && !isPage(this.active.path) && n > 0);
    const extra: MenuAction[] = [];
    if (this.inSearch) {
      extra.push({ label: "Search options", icon: "\uE721", action: () => showMenu(this.searchOptions(), document.activeElement as HTMLElement) });
      extra.push({ label: "Close search", icon: "\uE711", action: () => this.exitSearch() });
    } else if (bin) {
      extra.push({ label: "Empty Recycle Bin", icon: "\uE74D", disabled: !this.entries.length, action: () => void this.emptyBin() });
      extra.push(n ? { label: "Restore the selected items", icon: "\uE7A7", action: () => void this.restore(sel) } : { label: "Restore all items", icon: "\uE7A7", disabled: !this.entries.length, action: () => void this.restore(this.entries) });
    } else if (n === 1 && !sel[0].isDir && ARCHIVES.has(sel[0].ext)) {
      extra.push({ label: "Extract all", icon: "\uE8B7", action: () => void this.extract(sel[0]) });
    } else if (n && sel.every((e) => ROTATABLE.has(e.ext))) {
      if (n === 1) extra.push({ label: "Set as background", icon: "\uE771", action: () => this.verb(sel, "setdesktopwallpaper") });
      extra.push({ label: "Rotate left", icon: "\uE7AD", action: () => this.verb(sel, "rotate270", true) }, { label: "Rotate right", icon: "\uE7AD", action: () => this.verb(sel, "rotate90", true) });
    } else if (isDrive) {
      extra.push({ label: "Eject", icon: "\uF847", action: () => this.verb(sel, "eject") });
    }
    t.setExtras(extra);
  }

  private selectOnly(key: string): void {
    const tab = this.active;
    tab.selection = new Set([key]);
    tab.focus = tab.anchor = key;
  }

  private toggleKey(k: string): void {
    const tab = this.active;
    if (tab.selection.has(k)) tab.selection.delete(k);
    else tab.selection.add(k);
    tab.focus = tab.anchor = k;
    this.selectionChanged();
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

  private invertSelection(): void {
    const tab = this.active;
    const s = new Set<string>();
    for (const e of this.derived.visible) if (!tab.selection.has(this.keyOf(e))) s.add(this.keyOf(e));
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

  private onListPointerDown(i: number, ev: PointerEvent, onName: boolean): void {
    this.list.focus();
    const tab = this.active;
    this.pendingCollapse = null;
    const right = ev.button === 2;
    if (i < 0) {
      if (right) return;
      const clear = () => {
        if (!ev.ctrlKey && !ev.shiftKey) this.clearSelection();
      };
      clear();
      this.list.marquee(ev, () => {});
      return;
    }
    const e = this.entryAt(i);
    if (!e) return;
    const k = this.keyOf(e);
    const was = tab.selection.has(k);
    // blank row space of an unselected item: a click selects, a drag draws a rectangle
    if (!right && !onName && !was && !ev.ctrlKey && !ev.shiftKey) {
      this.selectOnly(k);
      this.focusRow = i;
      this.selectionChanged();
      this.list.marquee(ev, () => this.clicked(i, ev));
      return;
    }
    if (right) {
      if (!was) this.selectOnly(k);
      else tab.focus = k;
    } else if (ev.shiftKey) {
      const a = this.anchorIndex();
      this.selectRange(a < 0 ? i : a, i, ev.ctrlKey);
      if (a < 0) tab.anchor = k;
      tab.focus = k;
    } else if (ev.ctrlKey) {
      if (was) tab.selection.delete(k);
      else tab.selection.add(k);
      tab.focus = tab.anchor = k;
    } else if (!was) {
      this.selectOnly(k);
    } else {
      tab.focus = tab.anchor = k;
      this.pendingCollapse = k;
    }
    this.focusRow = i;
    this.selectionChanged();
    if (!tab.selection.has(k) || this.inBin) return;
    const dragged = this.selectedEntries();
    const draggedKeys = new Set(dragged.map((d) => pathKey(d.path)));
    const paths = dragged.map((d) => d.path);
    const label = dragged.length === 1 ? displayName(dragged[0]) : `${dragged.length} items`;
    trackDrag(ev, {
      label,
      icon: entryIcon(dragged[0], 32),
      resolve: (t) => this.resolveDrop(t, draggedKeys, paths),
      defaultEffect: (dest) => this.defaultEffect(paths, dest),
      onDrop: (dest, effect, menu) => this.onDrop(paths, dest, effect, menu),
      onLeaveWindow: () => void startNativeDrag(paths, label),
      onClick: () => {
        if (right) return;
        if (this.pendingCollapse !== null && !ev.ctrlKey && !ev.shiftKey) {
          this.selectOnly(this.pendingCollapse);
          this.selectionChanged();
        }
        this.pendingCollapse = null;
        this.clicked(i, ev);
      },
    });
  }

  /** A plain click finished on row i. */
  private clicked(i: number, ev: PointerEvent): void {
    if (this.settings.singleClick && !ev.ctrlKey && !ev.shiftKey) this.openRow(i);
  }

  private onMarquee(rows: number[], phase: "start" | "move" | "end", ev: PointerEvent): void {
    const tab = this.active;
    if (phase === "start") {
      this.marqueeBase = ev.ctrlKey || ev.shiftKey ? new Set(tab.selection) : new Set();
      return;
    }
    if (phase === "end") {
      this.marqueeBase = null;
      return;
    }
    const base = this.marqueeBase ?? new Set<string>();
    const s = new Set(base);
    for (const i of rows) {
      const e = this.entryAt(i);
      if (!e) continue;
      const k = this.keyOf(e);
      if (ev.ctrlKey && base.has(k)) s.delete(k);
      else s.add(k);
    }
    if (s.size === tab.selection.size && [...s].every((k) => tab.selection.has(k))) return;
    tab.selection = s;
    if (rows.length) {
      const e = this.entryAt(rows[rows.length - 1]);
      if (e) tab.focus = tab.anchor = this.keyOf(e);
    }
    this.selectionChanged();
  }

  // ================================================================ drag & drop

  private defaultEffect(paths: string[], dest: string): DropEffect {
    if (dest === "recycle:") return "move";
    // Same rule as Windows Explorer: same drive moves, another drive copies.
    const drive = (p: string) => p.slice(0, 2).toLowerCase();
    return paths.every((p) => drive(p) === drive(dest)) ? "move" : "copy";
  }

  private resolveDrop(t: Element | null, dragged: Set<string>, paths: string[]): DropTarget | null {
    if (!t) return null;
    const tabEl = this.tabStrip.tabAt(t);
    if (tabEl) {
      const tab = this.tabs.find((x) => String(x.id) === tabEl.dataset.id);
      if (!tab || tab.search || (isPage(tab.path) && tab.path !== "recycle:")) return null;
      return { path: tab.path, highlight: (on) => tabEl.classList.toggle("drop", on), hover: () => this.activate(tab) };
    }
    const el_ = t.closest<HTMLElement>(".nav-item, .crumb, .pg-item");
    if (el_?.dataset.path) {
      const path = el_.dataset.path;
      if (dragged.has(pathKey(path)) || (isPage(path) && path !== "recycle:")) return null;
      return { path, highlight: (on) => el_.classList.toggle("drop", on), hover: () => this.sidebar.hoverExpand(el_) };
    }
    const i = this.list.indexAtElement(t);
    const e = this.entryAt(i);
    if (e?.isDir && !dragged.has(pathKey(e.path)) && !this.inBin) {
      const key = pathKey(e.path);
      return {
        path: e.path,
        highlight: (on) => {
          this.dropKey = on ? key : this.dropKey === key ? null : this.dropKey;
          this.list.refreshClasses();
        },
      };
    }
    // empty space of another folder (after switching tabs mid-drag)
    if (this.list.viewport.contains(t) && this.writable && paths.length && !paths.every((p) => samePath(dirname(p), this.active.path))) {
      return { path: this.active.path, highlight: () => {} };
    }
    return null;
  }

  private onDrop(paths: string[], dest: string, effect: DropEffect, menu: { x: number; y: number } | null): void {
    if (dest === "recycle:") {
      void this.recycle(paths);
      return;
    }
    if (!menu) {
      void this.drop(paths, dest, effect);
      return;
    }
    const item = (label: string, eff: DropEffect): MenuItem => ({ label, action: () => void this.drop(paths, dest, eff) });
    showMenu([item("Copy here", "copy"), item("Move here", "move"), item("Create shortcuts here", "link"), "sep", { label: "Cancel", action: () => {} }], menu);
  }

  private async drop(paths: string[], dest: string, effect: DropEffect): Promise<void> {
    if (effect === "link") await this.makeShortcuts(paths, dest);
    else await this.transfer(paths, dest, effect);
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
    const targetAt = (x: number, y: number) => this.resolveDrop(document.elementFromPoint(x, y), new Set(), []);
    listenExternalDrops({
      hover: (x, y) => setHl(targetAt(x, y)),
      leave: () => setHl(null),
      drop: (paths, x, y) => {
        const dest = targetAt(x, y)?.path ?? (this.writable ? this.currentDir() : null);
        if (!dest) {
          toast("Drop onto a folder", "error");
          return;
        }
        this.onDrop(paths, dest, this.defaultEffect(paths, dest), null);
      },
    }).catch(() => {
      /* drag-drop events unavailable */
    });
  }

  // ================================================================ open

  private openRow(i: number): void {
    const e = this.entryAt(i);
    if (e) this.openEntry(e);
  }

  openEntry(e: Entry): void {
    if (this.inBin) {
      this.showProps([e]);
      return;
    }
    if (e.isDir) {
      this.navigate(e.path);
      return;
    }
    if (e.ext === "lnk") {
      // shortcuts to folders open in this window
      api.linkTarget(e.path).then(
        async (target) => {
          const r = target ? await api.resolveInput(target, "").catch(() => null) : null;
          if (r?.path && !r.file && !r.launched) this.navigate(r.path);
          else this.openExternal(e.path);
        },
        () => this.openExternal(e.path),
      );
      return;
    }
    if (e.ext === "zip") {
      openZipViewer(e);
      return;
    }
    if (inViewer(e)) {
      const vis = this.onPage ? [e] : this.derived.visible;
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

  /** Runs a Windows shell verb on the entries. */
  private verb(sel: Entry[], verb: string, refresh = false): void {
    api.invokeVerb(sel.map((e) => e.path), verb).then(
      () => {
        if (refresh) window.setTimeout(() => this.refresh(), 600);
      },
      (err) => toast(errMsg(err), "error", 5000),
    );
  }

  private share(sel: Entry[]): void {
    this.verb(sel, "Windows.ModernShare");
  }

  private showProps(sel: Entry[]): void {
    if (!sel.length) return;
    if (!this.settings.nativeProps && !isPage(sel[0].path) && !this.inBin) {
      showProperties(sel, this.sizes);
      return;
    }
    const names: Record<string, string> = { "recycle:": "::{645FF040-5081-101B-9F08-00AA002F954E}", "thispc:": "::{20D04FE0-3AEA-1069-A2D8-08002B30309D}", "network:": "::{F02C1A0D-BE21-4350-88B0-7367FC96EF3C}" };
    api.showProperties(sel.map((e) => names[e.path] ?? e.path)).catch((err) => toast(errMsg(err), "error"));
  }

  // ================================================================ preview / details pane

  private syncPreview(): void {
    if (this.settings.pane === "off") return;
    if (this.settings.pane === "details") {
      const tab = this.active;
      const count = this.onPage ? this.pages.count : this.entries.length;
      const here = placeEntry(tab.search?.root ?? tab.path);
      this.details.show(this.selectedEntries(), here, titleFor(here.path), count);
      return;
    }
    const sel = this.selectedEntries();
    let target: Entry | null = null;
    if (sel.length === 1) {
      const f = this.focusedEntry();
      target = f && sel.includes(f) ? f : sel[0];
    }
    if (this.inBin) target = null;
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

  private setPane(pane: Settings["pane"]): void {
    this.settings.pane = pane;
    if (pane !== "off") this.settings.lastPane = pane;
    this.persistSettings();
    this.applyLayout();
    this.toolbar.setPane(pane, this.settings.lastPane);
    if (pane !== "preview") this.showPreview(null);
    if (pane !== "details") this.details.clear();
    this.syncPreview();
  }
  private togglePane(p: "details" | "preview"): void {
    this.setPane(this.settings.pane === p ? "off" : p);
  }

  // ================================================================ view / sort / filter

  private currentView(): FolderView {
    const t = this.active;
    return { view: this.view, iconPx: this.iconPx, sortKey: t.sortKey, sortAsc: t.sortAsc, groupBy: t.groupBy, groupDesc: t.groupDesc };
  }

  /** The remembered view of the active folder, or Explorer's defaults for its kind. */
  private applyFolderView(): void {
    const tab = this.active;
    const place = this.places.find((p) => samePath(p.path, tab.path))?.kind;
    const d: FolderView = { view: this.settings.view, iconPx: this.settings.iconPx, sortKey: "name", sortAsc: true, groupBy: "none", groupDesc: false };
    if (place === "downloads") Object.assign(d, { sortKey: "modified", sortAsc: false, groupBy: "date" });
    else if (place === "pictures" || place === "videos") Object.assign(d, { view: "icons", iconPx: 96 });
    else if (tab.path === "gallery:") Object.assign(d, { view: "icons", iconPx: 160, sortKey: "modified", sortAsc: false, groupBy: "date" });
    else if (tab.path === "recycle:") Object.assign(d, { view: "details", sortKey: "deleted", sortAsc: false });
    const v = { ...d, ...(folderView(pathKey(tab.path)) ?? {}) };
    if (!this.inBin && (v.sortKey === "deleted" || v.sortKey === "original")) v.sortKey = "name";
    this.view = v.view;
    this.iconPx = v.iconPx || 96;
    tab.sortKey = v.sortKey;
    tab.sortAsc = v.sortAsc;
    tab.groupBy = v.groupBy;
    tab.groupDesc = v.groupDesc;
  }

  private rememberView(): void {
    if (!this.inSearch) setFolderView(pathKey(this.active.path), this.currentView());
  }

  setView(mode: ViewMode, px = this.iconPx): void {
    if (this.onPage || (mode === this.view && (mode !== "icons" || px === this.iconPx))) return;
    const focus = this.focusedIndex();
    this.view = mode;
    if (mode === "icons") this.iconPx = px;
    this.rememberView();
    this.pushListView();
    if (focus >= 0) this.list.ensureVisible(focus);
  }

  /** Applies changed settings everywhere they matter. */
  private applySettings(p: Partial<Settings>): void {
    Object.assign(this.settings, p);
    this.persistSettings();
    setIconSet(this.settings.iconSet);
    setShowExt(this.settings.showExt);
    this.applyLayout();
    this.pushListView();
    if ("showHidden" in p || "showSystem" in p || "iconSet" in p || "showRecentFiles" in p) {
      if ("iconSet" in p) {
        this.sidebar.setPlaces(this.places);
        void this.refreshQuick();
      }
      this.refresh();
      return;
    }
    if ("folderSizes" in p && !this.settings.folderSizes) this.sizes.cancel();
    this.sortedAs = "";
    if (!this.onPage) this.applyView(this.list.scrollTop);
    this.requestFolderSizes();
    this.renderChrome();
  }

  setSort(key: SortKey, asc: boolean): void {
    const tab = this.active;
    tab.sortKey = key;
    tab.sortAsc = asc;
    this.rememberView();
    this.applyView(0);
    const f = this.focusedIndex();
    if (f >= 0) this.list.ensureVisible(f);
  }

  private setGroup(g: GroupBy, desc = this.active.groupDesc): void {
    const tab = this.active;
    if (g !== tab.groupBy) desc = g === "date" || g === "created" ? false : desc;
    tab.groupBy = g;
    tab.groupDesc = desc;
    tab.collapsed = new Set();
    this.rememberView();
    this.applyView(0);
  }

  private setFilter(text: string): void {
    const tab = this.active;
    if (tab.search || this.onPage) return; // the box holds the search query; Enter runs it
    if (text === tab.filter) return;
    tab.filter = text;
    this.applyView(0);
  }

  private filterSubmit(_deep: boolean): void {
    const q = this.toolbar.filterText.trim();
    if (!q) {
      if (this.inSearch) this.exitSearch();
      return;
    }
    this.runSearch(q);
  }

  private filterEscape(): void {
    const tab = this.active;
    if (tab.search) this.exitSearch();
    else {
      const had = this.toolbar.filterText !== "";
      this.toolbar.setFilter("");
      this.setFilter("");
      if (!had) this.focusContent();
    }
  }

  private runSearch(q: string): void {
    const tab = this.active;
    const root = tab.search ? tab.search.root : tab.path;
    if (root === "recycle:" || root === "network:") return; // the filter already covers these
    if (!tab.search) tab.scrollTop = this.list.scrollTop;
    tab.search = { query: q, root };
    tab.selection = new Set();
    tab.focus = tab.anchor = null;
    tab.colFilter = new Map();
    tab.collapsed = new Set();
    tab.groupBy = "none";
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
    void this.load({ scrollTop: tab.scrollTop }).then(() => this.focusContent());
  }

  /** Explorer's "Search options", expressed as filter tokens. */
  private searchOptions(): MenuItem[] {
    const q = this.active.search?.query ?? "";
    const set = (re: RegExp, token: string) => () => this.runSearch([q.replace(re, "").trim(), token].filter(Boolean).join(" "));
    const group = (label: string, icon: string, re: RegExp, opts: [string, string][]): MenuItem => ({
      label,
      icon,
      sub: () => [
        { label: "Any", checked: !re.test(q), radio: true, action: set(re, "") },
        ...opts.map(([l, t]): MenuItem => ({ label: l, checked: q.includes(t), radio: true, action: set(re, t) })),
      ],
    });
    return [
      group("Date modified", "", /\bdate:\S+/, [["Today", "date:today"], ["Yesterday", "date:yesterday"], ["This week", "date:week"], ["This month", "date:month"], ["This year", "date:year"]]),
      group("Kind", "", /\bkind:\S+/, [["Folder", "kind:folder"], ["Document", "kind:document"], ["Picture", "kind:image"], ["Video", "kind:video"], ["Music", "kind:audio"], ["Program", "kind:executable"], ["Archive", "kind:archive"], ["Code", "kind:code"]]),
      group("Size", "", /\bsize[<>=]+\S+/, [["Tiny (under 16 KB)", "size<16kb"], ["Small (under 1 MB)", "size<1mb"], ["Over 1 MB", "size>1mb"], ["Over 128 MB", "size>128mb"], ["Over 1 GB", "size>1gb"]]),
      "sep",
      { label: "Show this folder only", action: () => {
        this.exitSearch();
        this.toolbar.setFilter(q);
        this.setFilter(q);
      } },
    ];
  }

  // ================================================================ menus

  private sortItems(): MenuItem[] {
    const tab = this.active;
    const s = (k: SortKey): MenuItem => ({ label: SORT_LABEL[k], checked: tab.sortKey === k, radio: true, disabled: this.onPage, action: () => this.setSort(k, tab.sortAsc) });
    const main: SortKey[] = this.inBin ? ["name", "original", "deleted", "size", "type"] : ["name", "modified", "type"];
    const more: SortKey[] = this.inBin ? ["modified"] : ["size", "created", "accessed", "ext", "kind"];
    return [
      ...main.map(s),
      { label: "More", sub: () => more.map(s) },
      "sep",
      { label: "Ascending", checked: tab.sortAsc, radio: true, disabled: this.onPage, action: () => this.setSort(tab.sortKey, true) },
      { label: "Descending", checked: !tab.sortAsc, radio: true, disabled: this.onPage, action: () => this.setSort(tab.sortKey, false) },
      "sep",
      { label: "Group by", sub: () => this.groupItems(), disabled: this.onPage },
    ];
  }

  private groupItems(): MenuItem[] {
    const tab = this.active;
    const groups: GroupBy[] = ["name", "date", "type", "size", "created", "kind", "none"];
    return [
      ...groups.map((g): MenuItem => ({ label: GROUP_LABEL[g], checked: tab.groupBy === g, radio: true, action: () => this.setGroup(g) })),
      "sep",
      { label: "Ascending", checked: !tab.groupDesc, radio: true, disabled: tab.groupBy === "none", action: () => this.setGroup(tab.groupBy, false) },
      { label: "Descending", checked: tab.groupDesc, radio: true, disabled: tab.groupBy === "none", action: () => this.setGroup(tab.groupBy, true) },
    ];
  }

  private viewModeItems(): MenuItem[] {
    return VIEWS.map((v) => ({
      label: v.label,
      icon: v.icon,
      checked: (this.view === v.mode && (v.mode !== "icons" || this.iconPx === v.px)) || undefined,
      radio: true,
      shortcut: v.key,
      disabled: this.onPage,
      action: () => this.setView(v.mode, v.px || undefined),
    }));
  }

  private viewItems(): MenuItem[] {
    const s = this.settings;
    const flip = (key: "navOn" | "checkboxes" | "showExt" | "showHidden" | "showSystem" | "thumbs" | "folderSizes", label: string): MenuItem => ({
      label, checked: s[key], keep: true, action: () => this.applySettings({ [key]: !s[key] }),
    });
    return [
      ...this.viewModeItems(),
      "sep",
      { label: "Details pane", icon: "", checked: s.pane === "details", shortcut: KEY.details, action: () => this.togglePane("details") },
      { label: "Preview pane", icon: "", checked: s.pane === "preview", shortcut: KEY.preview, action: () => this.togglePane("preview") },
      "sep",
      { label: "Compact view", icon: "", checked: s.density === 0, action: () => this.applySettings({ density: s.density === 0 ? 1 : 0 }) },
      {
        label: "Show",
        sub: () => [
          flip("navOn", "Navigation pane"),
          { label: "Details pane", checked: s.pane === "details", shortcut: KEY.details, action: () => this.togglePane("details") },
          { label: "Preview pane", checked: s.pane === "preview", shortcut: KEY.preview, action: () => this.togglePane("preview") },
          "sep",
          flip("checkboxes", "Item check boxes"),
          flip("showExt", "File name extensions"),
          flip("showHidden", "Hidden items"),
          flip("showSystem", "Protected operating system files"),
          "sep",
          flip("thumbs", "Thumbnails"),
          flip("folderSizes", "Folder sizes"),
          { label: "Lumen icons", checked: s.iconSet === "lumen", action: () => this.applySettings({ iconSet: s.iconSet === "lumen" ? "windows" : "lumen" }) },
        ],
      },
    ];
  }

  private async newMenuItems(): Promise<MenuItem[]> {
    if (!this.templates.length) this.templates = await api.newTemplates().catch(() => []);
    const off = !this.writable;
    return [
      { label: "Folder", node: () => shellIcon("dir:", 16, "i-folder"), shortcut: KEY.newFolder, disabled: off, action: () => void this.newFolder() },
      { label: "Shortcut", icon: "", disabled: off, action: () => void api.shortcutWizard(this.active.path).catch((e) => toast(errMsg(e), "error")) },
      "sep",
      ...this.templates.map((t): MenuItem => ({ label: t.name, node: () => shellIcon("ext:" + t.ext, 16, "i-file"), disabled: off, action: () => void this.newFile(t) })),
    ];
  }

  private showOverflow(anchor: HTMLElement): void {
    const tab = this.active;
    const sel = this.selectedEntries();
    const real = this.writable;
    showMenu(
      [
        { label: this.ops.undoLabel ? `Undo ${this.ops.undoLabel}` : "Undo", icon: "", shortcut: KEY.undo, disabled: !this.ops.undoLabel, action: () => void this.undo() },
        { label: this.ops.redoLabel ? `Redo ${this.ops.redoLabel}` : "Redo", icon: "", shortcut: KEY.redo, disabled: !this.ops.redoLabel, action: () => void this.redo() },
        "sep",
        { label: "Pin to Quick access", icon: "", disabled: !(sel.length === 1 ? sel[0].isDir : real), action: () => void this.pin(sel.length === 1 ? sel[0].path : tab.path) },
        ...(sel.length
          ? [
              { label: "Copy path", icon: "", shortcut: KEY.copyPath, action: () => this.copyPaths() },
              { label: "Compress to ZIP file", icon: "", disabled: !real, action: () => void this.compress(sel) },
            ]
          : []),
        "sep",
        { label: "Select all", icon: "", shortcut: KEY.selectAll, disabled: this.onPage, action: () => this.selectAll() },
        { label: "Select none", icon: "", disabled: this.onPage, action: () => this.clearSelection() },
        { label: "Invert selection", icon: "", disabled: this.onPage, action: () => this.invertSelection() },
        "sep",
        { label: "Map network drive", icon: "", action: () => void api.networkDriveDialog(true).then(() => this.loadPlaces()) },
        { label: "Disconnect network drive", icon: "", action: () => void api.networkDriveDialog(false).then(() => this.loadPlaces()) },
        "sep",
        { label: "Tools", icon: "", sub: () => this.toolItems() },
        { label: "Command palette", icon: "", shortcut: KEY.palette, action: () => this.openPalette() },
        "sep",
        { label: "Properties", icon: "", shortcut: KEY.properties, action: () => this.properties() },
        { label: "Options", icon: "", action: () => this.openOptions() },
      ],
      anchor,
    );
  }

  /** Everything File Explorer doesn't have. */
  private toolItems(): MenuItem[] {
    const sel = this.selectedEntries();
    const noFolder = isPage(this.active.path) && !this.inSearch;
    return [
      { label: "AI Sort selection…", icon: "", shortcut: KEY.aiSort, disabled: noFolder || this.inSearch || !sel.length, action: () => this.aiSort() },
      { label: sel.length ? "Ask AI about selection…" : "Ask AI about this folder…", icon: "", shortcut: KEY.askAi, disabled: noFolder && !sel.length, action: () => this.askAi() },
      { label: "Undo last AI sort / batch rename", icon: "", action: () => void undoLastSort(() => this.refresh()) },
      "sep",
      { label: "Batch rename…", icon: "", disabled: !this.canBatchRename(sel), action: () => this.batchRename() },
      { label: "Find duplicates…", icon: "", disabled: noFolder, action: () => this.findDuplicates() },
      { label: "Disk usage…", icon: "", disabled: noFolder, action: () => this.diskUsage() },
      { label: "Show folder sizes", checked: this.settings.folderSizes, action: () => this.toggleFolderSizes() },
      "sep",
      { label: "Open in Terminal", icon: "", shortcut: KEY.terminal, disabled: noFolder, action: () => this.openTerminalAt() },
      { label: "Open in VS Code", icon: "", shortcut: KEY.vscode, disabled: noFolder, action: () => this.openVscodeAt() },
      { label: "Open in Windows Explorer", icon: "", disabled: noFolder, action: () => this.openExternal(this.currentDir()) },
    ];
  }

  private openOptions(): void {
    openOptions(this.settings, {
      apply: (p) => this.applySettings(p),
      applyToAllFolders: () => {
        resetFolderViews(this.currentView());
        toast("This view now applies to every folder", "ok");
      },
      resetFolders: () => {
        resetFolderViews();
        this.refresh();
        toast("Folder views reset", "ok");
      },
      clearHistory: () => {
        this.recent = [];
        this.addrHistory = [];
        saveStored("recent", []);
        saveStored("addr", []);
        this.sidebar.setRecent([], this.settings.recentOpen);
        toast("History cleared", "ok");
      },
    });
  }

  private showColumnMenu(ev: MouseEvent): void {
    const cols = this.settings.columns;
    const fixed = this.inSearch || this.inBin || this.active.path === "gallery:";
    const over = (ev.target as HTMLElement).closest<HTMLElement>(".h-cell")?.dataset.col as ColId | undefined;
    const toggle = (c: ColId): MenuItem => ({
      label: COLS[c].label,
      checked: cols.includes(c),
      disabled: fixed,
      keep: true,
      action: () => this.setColumns(this.settings.columns.includes(c) ? this.settings.columns.filter((x) => x !== c) : [...this.settings.columns, c]),
    });
    const usual: ColId[] = ["modified", "type", "size", "created", "authors", "tags", "title"];
    showMenu(
      [
        { label: "Size column to fit", disabled: !over, action: () => over && this.list.fitColumn(over) },
        { label: "Size all columns to fit", action: () => this.list.fitAll() },
        "sep",
        { label: "Name", checked: true, disabled: true },
        ...usual.map(toggle),
        { label: "More", sub: () => PICKABLE.filter((c) => !usual.includes(c)).map(toggle) },
        "sep",
        { label: "Reset columns", disabled: fixed, action: () => this.setColumns(["name", "modified", "type", "size"]) },
      ],
      { x: ev.clientX, y: ev.clientY },
    );
  }

  /** Check list of the buckets in a column, like the arrow on Explorer's headers. */
  private showColFilter(col: ColId, anchor: HTMLElement): void {
    const by = COLS[col].filter;
    if (!by) return;
    const tab = this.active;
    const g = grouper(by, this.entries);
    const present = new Set(this.entries.map((e) => g.labels[g.of(e)]));
    const allowed = tab.colFilter.get(by);
    const apply = () => {
      this.applyView(0);
      this.scheduleStatus();
    };
    showMenu(
      [
        ...g.labels.filter((l) => present.has(l)).map((l): MenuItem => ({
          label: l,
          checked: !!allowed?.has(l),
          keep: true,
          action: () => {
            const s = tab.colFilter.get(by) ?? new Set<string>();
            if (s.has(l)) s.delete(l);
            else s.add(l);
            if (s.size) tab.colFilter.set(by, s);
            else tab.colFilter.delete(by);
            apply();
          },
        })),
        "sep",
        { label: "Clear filter", disabled: !allowed, action: () => {
          tab.colFilter.delete(by);
          apply();
        } },
      ],
      anchor,
    );
  }

  // ================================================================ pins

  private async pin(path: string): Promise<void> {
    try {
      await api.invokeVerb([path], "pintohome");
    } catch {
      // Windows refused (policy, odd location): keep it in this app's own list
      if (!this.settings.pinned.some((p) => samePath(p, path))) this.settings.pinned.push(path);
      this.persistSettings();
    }
    window.setTimeout(() => void this.refreshQuick(), 400);
    if (this.onPage) window.setTimeout(() => this.refresh(), 500);
  }

  private async unpin(path: string, how: "win" | "app"): Promise<void> {
    if (how === "app") {
      this.settings.pinned = this.settings.pinned.filter((p) => !samePath(p, path));
      this.persistSettings();
    } else {
      await api.unpinHome(path).catch((e) => toast(errMsg(e), "error"));
    }
    window.setTimeout(() => void this.refreshQuick(), 400);
    if (this.onPage) window.setTimeout(() => this.refresh(), 500);
  }

  // ================================================================ context menus

  private showNavMenu(p: string, pin: "win" | "app" | "", ev: MouseEvent): void {
    const page = isPage(p);
    const drive = /^[a-z]:\\?$/i.test(p);
    const at = { x: ev.clientX, y: ev.clientY };
    showMenu(
      [
        { label: "Open", icon: "", action: () => this.navigate(p) },
        { label: "Open in new tab", icon: "", action: () => this.newTab(p, true) },
        { label: "Open in new window", icon: "", action: () => this.newWindow(p) },
        "sep",
        ...(p === "recycle:" ? [{ label: "Empty Recycle Bin", icon: "", action: () => void this.emptyBin() }] : []),
        ...(p === "thispc:" ? [{ label: "Map network drive", icon: "", action: () => void api.networkDriveDialog(true).then(() => this.loadPlaces()) }] : []),
        ...(page
          ? []
          : ([
              pin
                ? { label: "Unpin from Quick access", icon: "", action: () => void this.unpin(p, pin) }
                : { label: "Pin to Quick access", icon: "", action: () => void this.pin(p) },
              { label: "Copy as path", icon: "", shortcut: KEY.copyPath, action: () => void copyText(`"${p}"`).then(() => toast("Path copied")) },
              ...(drive ? [{ label: "Eject", icon: "", action: () => this.verb([placeEntry(p)], "eject") }] : []),
              "sep",
              { label: "Open in Terminal", icon: "", action: () => this.openTerminalAt(p) },
              { label: "Open in VS Code", icon: "", action: () => this.openVscodeAt(p) },
              { label: "Show in Windows Explorer", icon: "", action: () => this.reveal(p) },
            ] as MenuItem[])),
        "sep",
        ...(p === "home:" || p === "gallery:" ? [] : [{ label: "Properties", icon: "", action: () => this.showProps([placeEntry(p)]) }]),
        ...(page ? [] : ([{ label: "Show more options", icon: "", action: () => void this.nativeMenu([p], at) }] as MenuItem[])),
      ],
      at,
    );
  }

  private onListContext(i: number, ev: MouseEvent): void {
    const tab = this.active;
    // the menu key: act on the selection, at the focused item
    if (ev.button !== 2 && tab.selection.size) {
      const f = this.focusedIndex();
      const r = this.list.elementFor(f)?.getBoundingClientRect();
      this.showItemMenu(this.selectedEntries(), r ? { clientX: r.left + 40, clientY: r.bottom - 4, shiftKey: ev.shiftKey } : ev);
      return;
    }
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
    if (!sel.length) this.showBackgroundMenu(ev);
    else this.showItemMenu(sel, ev);
  }

  private showBackgroundMenu(ev: { clientX: number; clientY: number; shiftKey: boolean }): void {
    const at = { x: ev.clientX, y: ev.clientY };
    const here = this.currentDir();
    if (ev.shiftKey && this.writable) {
      void this.nativeMenu([], at);
      return;
    }
    const real = this.writable;
    showMenu(
      [
        { label: "View", icon: "", sub: () => this.viewModeItems() },
        { label: "Sort by", icon: "", sub: () => this.sortItems().filter((x) => typeof x === "string" || !("label" in x) || x.label !== "Group by") },
        { label: "Group by", icon: "", sub: () => this.groupItems() },
        { label: "Refresh", icon: "", shortcut: KEY.refresh, action: () => this.refresh() },
        "sep",
        ...(this.inBin
          ? ([
              { label: "Empty Recycle Bin", icon: "", disabled: !this.entries.length, action: () => void this.emptyBin() },
              { label: "Restore all items", icon: "", disabled: !this.entries.length, action: () => void this.restore(this.entries) },
            ] as MenuItem[])
          : ([
              { label: "Paste", icon: "", shortcut: "Ctrl+V", disabled: !this.clip || !real, action: () => void this.paste() },
              { label: "Paste shortcut", icon: "", disabled: !this.clip || !real, action: () => void this.pasteShortcut() },
              ...(this.ops.undoLabel ? [{ label: `Undo ${this.ops.undoLabel}`, icon: "", shortcut: KEY.undo, action: () => void this.undo() }] : []),
              ...(this.ops.redoLabel ? [{ label: `Redo ${this.ops.redoLabel}`, icon: "", shortcut: KEY.redo, action: () => void this.redo() }] : []),
              "sep",
              { label: "New", icon: "", disabled: !real, sub: () => this.newMenuItems() },
              "sep",
              { label: "Open in Terminal", icon: "", shortcut: KEY.terminal, disabled: !real, action: () => this.openTerminalAt() },
              { label: "Open in VS Code", icon: "", shortcut: KEY.vscode, disabled: !real, action: () => this.openVscodeAt() },
              { label: "Tools", icon: "", sub: () => this.toolItems() },
              "sep",
              { label: "Copy folder path", icon: "", disabled: isPage(here), action: () => void copyText(here).then(() => toast("Path copied")) },
            ] as MenuItem[])),
        { label: "Properties", icon: "", shortcut: KEY.properties, action: () => this.properties() },
        "sep",
        { label: "Show more options", icon: "", shortcut: "Shift+F10", disabled: !real, action: () => void this.nativeMenu([], at) },
      ],
      at,
    );
  }

  private showItemMenu(sel: Entry[], ev: { clientX: number; clientY: number; shiftKey: boolean }, pinned = false): void {
    if (!sel.length) return;
    const one = sel.length === 1 ? sel[0] : null;
    const at = { x: ev.clientX, y: ev.clientY };
    const search = this.inSearch;
    const paths = sel.map((e) => e.path);

    if (this.inBin) {
      showMenu(
        [
          { label: "Restore", icon: "", action: () => void this.restore(sel) },
          { label: "Cut", icon: "", shortcut: "Ctrl+X", action: () => this.toClipboard("cut") },
          { label: "Delete", icon: "", shortcut: "Del", danger: true, action: () => void this.deleteSelected(true) },
          "sep",
          { label: "Properties", icon: "", shortcut: KEY.properties, action: () => this.showProps(sel) },
        ],
        at,
      );
      return;
    }
    if (ev.shiftKey) {
      void this.nativeMenu(paths, at, true);
      return;
    }
    const drive = !!one && /^[a-z]:\\?$/i.test(one.path);
    const files = sel.every((e) => !e.isDir);
    const images = sel.every((e) => ROTATABLE.has(e.ext));
    const items: MenuItem[] = [
      {
        row: [
          { label: "Cut", icon: "", shortcut: "Ctrl+X", disabled: drive, action: () => this.toClipboard("cut") },
          { label: "Copy", icon: "", shortcut: "Ctrl+C", disabled: drive, action: () => this.toClipboard("copy") },
          ...(one?.isDir ? [{ label: `Paste into "${one.name}"`, icon: "", disabled: !this.clip, action: () => void this.paste(one.path) }] : []),
          { label: "Rename", icon: "", shortcut: "F2", disabled: drive || this.onPage, action: () => (one ? void this.rename() : this.batchRename()) },
          ...(files ? [{ label: "Share", icon: "", action: () => this.share(sel) }] : []),
          { label: "Delete", icon: "", shortcut: "Del", disabled: drive, action: () => void this.deleteSelected() },
        ],
      },
      "sep",
      { label: "Open", icon: one?.isDir ? "" : "", shortcut: "Enter", action: () => this.openEntry(one ?? sel[0]) },
    ];
    if (one && !one.isDir) {
      items.push({ label: "Open with", icon: "", sub: () => this.openWithItems(one) });
      if (inViewer(one) || one.ext === "zip") items.push({ label: "Open with default app", icon: "", action: () => this.openExternal(one.path) });
      if (RUNNABLE.has(one.ext) || one.ext === "lnk") items.push({ label: "Run as administrator", icon: "", action: () => this.verb(sel, "runas") });
      if (["txt", "bat", "cmd", "ps1", "jpg", "jpeg", "png", "bmp"].includes(one.ext)) items.push({ label: "Edit", icon: "", action: () => this.verb(sel, "edit") });
    }
    if (files && sel.every((e) => ["image", "document", "text", "code"].includes(kindOf(e.ext)))) items.push({ label: "Print", icon: "", action: () => this.verb(sel, "print") });
    if (images) {
      if (one) items.push({ label: "Set as desktop background", icon: "", action: () => this.verb(sel, "setdesktopwallpaper") });
      items.push({ label: "Rotate right", icon: "", action: () => this.verb(sel, "rotate90", true) }, { label: "Rotate left", icon: "", action: () => this.verb(sel, "rotate270", true) });
    }
    if (one?.isDir) {
      items.push(
        { label: "Open in new tab", icon: "", action: () => this.newTab(one.path, true) },
        { label: "Open in new window", icon: "", action: () => this.newWindow(one.path) },
      );
      const app = this.settings.pinned.some((p) => samePath(p, one.path));
      items.push(
        pinned || app
          ? { label: "Unpin from Quick access", icon: "", action: () => void this.unpin(one.path, app ? "app" : "win") }
          : { label: "Pin to Quick access", icon: "", action: () => void this.pin(one.path) },
        { label: "Pin to Start", icon: "", action: () => this.verb(sel, "pintostartscreen") },
      );
      if (drive) items.push({ label: "Eject", icon: "", action: () => this.verb(sel, "eject") });
    }
    if (search || this.onPage || this.active.path === "gallery:") {
      items.push({ label: "Open file location", icon: "", action: () => this.navigate(dirname((one ?? sel[0]).path), (one ?? sel[0]).name) });
    }
    if (one && ARCHIVES.has(one.ext)) items.push({ label: "Extract All…", icon: "", action: () => void this.extract(one) });
    items.push(
      { label: "Compress to ZIP file", icon: "", disabled: drive || !this.writable, action: () => void this.compress(sel) },
      { label: "Copy as path", icon: "", shortcut: KEY.copyPath, action: () => this.copyPaths(sel) },
      { label: "Create shortcut", icon: "", disabled: !this.writable, action: () => void this.makeShortcuts(paths, this.active.path) },
      { label: "Properties", icon: "", shortcut: KEY.properties, action: () => this.showProps(sel) },
      "sep",
      { label: "AI Sort selection…", icon: "", shortcut: KEY.aiSort, disabled: !this.writable, action: () => this.aiSort() },
      { label: "Ask AI about selection…", icon: "", shortcut: KEY.askAi, action: () => this.askAi() },
      { label: "Batch rename…", icon: "", disabled: !this.canBatchRename(sel), action: () => this.batchRename() },
    );
    if (one?.isDir) {
      items.push(
        { label: "Open in Terminal", icon: "", action: () => this.openTerminalAt(one.path) },
        { label: "Open in VS Code", icon: "", action: () => this.openVscodeAt(one.path) },
        { label: "Find duplicates…", icon: "", action: () => openDuplicates(one.path, () => this.refresh()) },
        { label: "Disk usage…", icon: "", action: () => openDiskUsage(one.path, (p) => this.navigate(p)) },
      );
    }
    items.push(
      { label: "Show in Windows Explorer", icon: "", action: () => this.reveal(sel[0].path) },
      "sep",
      { label: "Show more options", icon: "", shortcut: "Shift+F10", action: () => void this.nativeMenu(paths, at) },
    );
    showMenu(items, at);
  }

  private async openWithItems(e: Entry): Promise<MenuItem[]> {
    const apps = await api.openWithList(e.path).catch(() => []);
    return [
      ...apps.map((a): MenuItem => ({
        label: a.name,
        node: () => (/\.exe$/i.test(a.id) ? shellIcon(a.id, 16, "i-exe") : fl("")),
        action: () => void api.openWith([e.path], a.id).catch((err) => toast(errMsg(err), "error")),
      })),
      "sep",
      { label: "Choose another app", icon: "", action: () => void api.openWithDialog(e.path).catch((err) => toast(errMsg(err), "error")) },
    ];
  }

  /** The classic Windows menu ("Show more options"), with every installed shell extension. */
  private async nativeMenu(paths: string[], at: { x: number; y: number }, extended = false): Promise<void> {
    try {
      const win = getCurrentWindow();
      const [pos, scale] = await Promise.all([win.innerPosition(), win.scaleFactor()]);
      const dir = paths.length ? dirname(paths[0]) : this.currentDir();
      const verb = await api.contextMenu(paths, dir, pos.x + at.x * scale, pos.y + at.y * scale, extended);
      if (verb === "rename") void this.rename();
      else if (verb === "delete") void this.deleteSelected();
      else if (verb === "cut" || verb === "copy") this.toClipboard(verb);
      else if (verb) {
        void this.syncClip();
        window.setTimeout(() => void this.quietReload(), 500);
        if (/pin|home/i.test(verb)) window.setTimeout(() => void this.refreshQuick(), 600);
      }
    } catch (e) {
      toast(errMsg(e), "error", 5000);
    }
  }

  // ================================================================ file operations

  private command(id: CommandId): void {
    switch (id) {
      case "cut":
      case "copy":
        this.toClipboard(id);
        break;
      case "paste":
        void this.paste();
        break;
      case "rename":
        if (this.selectedEntries().length > 1) this.batchRename();
        else void this.rename();
        break;
      case "share":
        this.share(this.targets());
        break;
      case "delete":
        void this.deleteSelected();
        break;
    }
    if (id !== "rename") this.focusContent();
  }

  private copyPaths(list = this.targets()): void {
    const paths = list.map((e) => `"${e.path}"`);
    if (!paths.length) return;
    void copyText(paths.join("\r\n")).then(() => toast(paths.length > 1 ? `${paths.length} paths copied` : "Path copied"));
  }

  private setClip(paths: string[], mode: "copy" | "cut"): void {
    this.clip = paths.length ? { paths, mode, keys: new Set(mode === "cut" ? paths.map(pathKey) : []) } : null;
    if (!this.onPage) this.list.refreshClasses();
    this.syncCommands();
    this.scheduleStatus();
  }

  /** What's on the Windows clipboard (other apps may have changed it). */
  private async syncClip(): Promise<void> {
    try {
      const c = await api.clipGet();
      this.setClip(c.paths, c.cut ? "cut" : "copy");
    } catch {
      /* keep what we had */
    }
  }

  private toClipboard(mode: "copy" | "cut"): void {
    const t = this.targets();
    if (!t.length) return;
    const paths = t.map((e) => e.path);
    this.setClip(paths, mode);
    api.clipSet(paths, mode === "cut").catch((e) => toast(errMsg(e), "error"));
  }

  private async paste(dest?: string): Promise<void> {
    await this.syncClip();
    const clip = this.clip;
    if (!clip) return;
    const target = dest ?? (this.writable ? this.active.path : null);
    if (!target) return;
    if (clip.mode === "cut" && clip.paths.every((p) => samePath(dirname(p), target))) {
      this.setClip([], "copy");
      await api.clipSet([], false).catch(() => {});
      return;
    }
    const ok = await this.transfer(clip.paths, target, clip.mode === "cut" ? "move" : "copy", samePath(target, this.active.path));
    if (ok && clip.mode === "cut") {
      this.setClip([], "copy");
      await api.clipSet([], false).catch(() => {});
    }
  }

  private async pasteShortcut(): Promise<void> {
    await this.syncClip();
    if (this.clip && this.writable) await this.makeShortcuts(this.clip.paths, this.active.path);
  }

  private async makeShortcuts(paths: string[], dest: string): Promise<void> {
    try {
      const made = await api.createShortcuts(paths, dest);
      this.ops.noteCreated("Create shortcut", made);
      await this.reloadSelecting(made, dest);
    } catch (e) {
      toast(errMsg(e), "error", 6000);
    }
  }

  /** Refreshes, selecting new items when they landed in the current folder. */
  private async reloadSelecting(paths: string[], dest: string): Promise<void> {
    await this.load({ scrollTop: this.list.scrollTop });
    if (this.inSearch || !samePath(dest, this.active.path)) return;
    const names = new Set(paths.map((p) => basename(p)));
    const hit = this.derived.visible.filter((e) => names.has(e.name));
    if (!hit.length) return;
    this.active.selection = new Set(hit.map((e) => this.keyOf(e)));
    this.active.focus = this.active.anchor = this.keyOf(hit[0]);
    this.list.ensureVisible(this.focusedIndex());
    this.selectionChanged();
  }

  private async transfer(paths: string[], dest: string, mode: "copy" | "move", select = false): Promise<boolean> {
    if (mode === "move" && paths.every((p) => samePath(dirname(p), dest))) return false;
    try {
      const res = mode === "copy" ? await this.ops.copy(paths, dest) : await this.ops.move(paths, dest);
      this.report(res);
      if (select && res.done.length) await this.reloadSelecting(res.done.map((d) => d.to), dest);
      else this.refresh();
      return res.done.length > 0;
    } catch (e) {
      toast(`${mode === "copy" ? "Copy" : "Move"} failed: ${errMsg(e)}`, "error", 6000);
      return false;
    }
  }

  /** Only failures need a message: Windows already showed progress and conflicts. */
  private report(res: FileOpResult): void {
    if (!res.failed.length) return;
    const list = res.failed.slice(0, 4).map((f) => (f.item ? `${basename(f.item)}: ${f.error}` : f.error)).join("\n");
    const more = res.failed.length > 4 ? `\n…and ${res.failed.length - 4} more` : "";
    toast(list + more, "error", 8000);
  }

  private freeName(base: string, ext = ""): string {
    const existing = new Set(this.entries.map((e) => e.name.toLowerCase()));
    let name = base + ext;
    for (let n = 2; existing.has(name.toLowerCase()); n++) name = `${base} (${n})${ext}`;
    return name;
  }

  async newFolder(): Promise<void> {
    if (!this.writable) return;
    const dir = this.active.path;
    try {
      const created = await api.createFolder(dir, this.freeName("New folder"));
      this.ops.noteCreated("New folder", [created]);
      if (!samePath(this.active.path, dir)) return;
      await this.load({ scrollTop: this.list.scrollTop, focusKey: basename(created), edit: true });
    } catch (e) {
      toast(`Couldn't create folder: ${errMsg(e)}`, "error", 6000);
    }
  }

  private async newFile(t: NewTemplate): Promise<void> {
    if (!this.writable) return;
    const dir = this.active.path;
    try {
      const created = await api.createFile(dir, this.freeName(`New ${t.name}`, "." + t.ext));
      this.ops.noteCreated("New file", [created]);
      if (!samePath(this.active.path, dir)) return;
      await this.load({ scrollTop: this.list.scrollTop, focusKey: basename(created), edit: true });
    } catch (e) {
      toast(`Couldn't create the file: ${errMsg(e)}`, "error", 6000);
    }
  }

  /** Edits the name in place. Tab continues with the next item. */
  async rename(): Promise<void> {
    if (this.onPage || this.inBin) return;
    const sel = this.selectedEntries();
    const e = sel.length === 1 ? sel[0] : sel.length === 0 ? this.focusedEntry() : null;
    if (!e) return;
    const i = this.derived.rows.indexOf(e);
    if (i < 0) return;
    const shown = displayName(e);
    const hiddenExt = e.name.slice(shown.length);
    const { value, tab } = await this.list.editName(i, shown, !e.isDir && !hiddenExt);
    const next = tab ? this.entryAt(this.list.move(i, tab > 0 ? "down" : "up")) : null;
    const nextKey = next && next !== e ? this.keyOf(next) : undefined;
    if (value && value + hiddenExt !== e.name) {
      const name = value + hiddenExt;
      const oldExt = e.ext;
      const newExt = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
      if (!e.isDir && oldExt && oldExt !== newExt) {
        const ok = await confirmDialog({ title: "Rename", message: "If you change a file name extension, the file might become unusable.\n\nAre you sure you want to change it?", okLabel: "Yes" });
        if (!ok) return;
      }
      try {
        const newPath = await this.ops.rename(e.path, name);
        const key = this.inSearch || isPage(this.active.path) ? newPath : basename(newPath) || name;
        await this.load({ scrollTop: this.list.scrollTop, focusKey: nextKey ?? key, edit: !!nextKey });
        if (!nextKey) this.list.focus();
      } catch (err) {
        toast(`Couldn't rename: ${errMsg(err)}`, "error", 6000);
      }
    } else if (nextKey) {
      this.selectOnly(nextKey);
      this.selectionChanged();
      void this.rename();
    }
  }

  async deleteSelected(forever = false): Promise<void> {
    const t = this.targets();
    if (!t.length || t.some((e) => /^[a-z]:\\?$/i.test(e.path))) return;
    const idx = this.focusedIndex();
    const paths = t.map((e) => e.path);
    if (this.inBin) forever = true;
    if (!forever) {
      await this.recycle(paths, Math.max(0, idx));
      return;
    }
    try {
      this.report(await this.ops.erase(paths));
      await this.load({ scrollTop: this.list.scrollTop, fallbackIndex: Math.max(0, idx) });
    } catch (e) {
      toast(`Delete failed: ${errMsg(e)}`, "error", 6000);
    }
  }

  private async recycle(paths: string[], fallbackIndex?: number): Promise<void> {
    try {
      this.report(await this.ops.recycle(paths, this.settings.confirmDelete));
      await this.load({ scrollTop: this.list.scrollTop, fallbackIndex });
    } catch (e) {
      toast(`Delete failed: ${errMsg(e)}`, "error", 6000);
    }
  }

  private async emptyBin(): Promise<void> {
    await api.recycleEmpty().catch((e) => toast(errMsg(e), "error"));
    if (this.inBin) this.refresh();
  }

  private async restore(list: Entry[]): Promise<void> {
    try {
      await api.recycleRestore(list.map((e) => e.path));
    } catch (e) {
      toast(errMsg(e), "error", 6000);
    }
    this.refresh();
  }

  private async compress(sel: Entry[]): Promise<void> {
    if (!this.writable) return;
    const dir = this.active.path;
    toast("Compressing…", "info", 1500);
    try {
      const zip = await api.compress(sel.map((e) => e.path), dir);
      this.ops.noteCreated("Compress", [zip]);
      if (samePath(this.active.path, dir)) await this.load({ scrollTop: this.list.scrollTop, focusKey: basename(zip), edit: true });
    } catch (e) {
      toast(`Couldn't compress: ${errMsg(e)}`, "error", 6000);
    }
  }

  private async extract(e: Entry): Promise<void> {
    toast(`Extracting “${e.name}”…`, "info", 1500);
    try {
      const out = await api.extract(e.path);
      this.ops.noteCreated("Extract", [out]);
      if (!this.inSearch && samePath(dirname(out), this.active.path)) await this.load({ scrollTop: this.list.scrollTop, focusKey: basename(out) });
      else this.navigate(out);
    } catch (err) {
      toast(`Couldn't extract: ${errMsg(err)}`, "error", 6000);
    }
  }

  private async undo(): Promise<void> {
    try {
      const what = await this.ops.undo();
      if (what) toast(`Undone: ${what}`, "ok", 1800);
    } catch (e) {
      toast(`Couldn't undo: ${errMsg(e)}`, "error", 6000);
    }
  }

  private async redo(): Promise<void> {
    try {
      const what = await this.ops.redo();
      if (what) toast(`Redone: ${what}`, "ok", 1800);
    } catch (e) {
      toast(`Couldn't redo: ${errMsg(e)}`, "error", 6000);
    }
  }

  aiSort(): void {
    if (!this.writable) {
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
    if (sel.length < 2 || this.inBin) return false;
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

  /** The current folder for tools that need a real one. */
  private toolDir(): string | null {
    const d = this.currentDir();
    if (!isPage(d)) return d;
    toast("Open a folder first");
    return null;
  }

  private findDuplicates(): void {
    const d = this.toolDir();
    if (d) openDuplicates(d, () => this.refresh());
  }

  private diskUsage(): void {
    const d = this.toolDir();
    if (d) openDiskUsage(d, (p) => this.navigate(p));
  }

  private askAi(): void {
    let sel = this.selectedEntries();
    if (!sel.length) sel = this.entries.slice(0, ASK_AI_MAX);
    const d = this.onPage && sel.length ? dirname(sel[0].path) : this.toolDir();
    if (d) openAskAi(d, sel);
  }

  private openTerminalAt(path: string | null = this.toolDir()): void {
    if (path) api.openTerminal(path).catch((err) => toast(`Couldn't open a terminal: ${errMsg(err)}`, "error", 6000));
  }

  private openVscodeAt(path: string | null = this.toolDir()): void {
    if (path) api.openInVscode(path).catch((err) => toast(`Couldn't open VS Code: ${errMsg(err)}`, "error", 6000));
  }

  private properties(): void {
    const sel = this.selectedEntries();
    const here = this.currentDir();
    if (!sel.length && (here === "home:" || here === "gallery:")) return;
    this.showProps(sel.length ? sel : [placeEntry(here)]);
  }

  /** Space: open the focused file in the viewer, if it's something the viewer can show. */
  private quickLook(): void {
    const sel = this.selectedEntries();
    const e = this.focusedEntry() ?? (sel.length === 1 ? sel[0] : null);
    if (!e || !inViewer(e) || this.inBin) return;
    const vis = this.onPage ? [e] : this.derived.visible;
    this.showPreview(null); // release preview media before the viewer takes over
    openViewer(vis, Math.max(0, vis.indexOf(e)));
  }

  // ================================================================ zoom

  /** Ctrl+wheel: walks through the views like Explorer, with the icon sizes in between. */
  private zoom(d: 1 | -1): void {
    if (this.onPage) return;
    const at = ZOOM.findIndex(([m, px]) => m === this.view && (m !== "icons" || px === this.iconPx));
    const next = ZOOM[Math.max(0, Math.min(ZOOM.length - 1, (at < 0 ? 2 : at) + d))];
    this.setView(next[0], next[1] || undefined);
    const named = VIEWS.find((v) => v.mode === next[0] && (next[0] !== "icons" || v.px === next[1]));
    this.list.showHud(named?.label ?? `Icons ${next[1]} px`);
  }

  private zoomReset(): void {
    this.setView("details");
    this.setDensity(1);
  }

  private setDensity(d: number): void {
    const n = Math.max(0, Math.min(ROW_HEIGHTS.length - 1, d));
    if (n !== this.settings.density) this.applySettings({ density: n });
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
      out.push({ id: "goto:" + path, label: `Go to ${path}`, group: "Path", icon: "", run: go(path) });
      out.push({ id: "goto-tab:" + path, label: `Open ${path} in a new tab`, group: "Path", icon: "", run: () => this.newTab(path, true) });
    }
    const seen = new Set<string>();
    const folder = (p: string, group: string, label = titleFor(p), icon = "") => {
      const k = group + pathKey(p);
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ id: `${group}:${p}`, label, hint: p, group, icon, run: go(p) });
    };
    for (const p of this.recent) folder(p, "Recent", titleFor(p), "");
    for (const p of this.settings.pinned) folder(p, "Pinned", titleFor(p), "");
    out.push(...this.commands());
    for (const p of Object.keys(PAGES)) folder(p, "Place", PAGES[p], "");
    for (const p of this.places) folder(p.path, p.kind === "drive" ? "Drive" : "Place", p.name || titleFor(p.path), p.kind === "drive" ? "" : "");
    return out;
  }

  /** Every action, for the command palette. */
  private commands(): Command[] {
    const tab = this.active;
    const search = this.inSearch;
    const sel = this.selectedEntries();
    const s = this.settings;
    const real = this.writable;
    const onOff = (on: boolean) => (on ? "On" : "Off");
    const c = (id: string, label: string, run: () => void, extra: Partial<Command> = {}): Command => ({ id, label, run, group: "Action", ...extra });
    const keys: SortKey[] = ["name", "modified", "type", "size", "created", "accessed", "ext", "kind"];
    const groups: GroupBy[] = ["none", "name", "date", "type", "size", "created", "kind"];
    return [
      c("back", "Go back", () => this.back(), { shortcut: KEY.back, icon: "", disabled: !tab.back.length && !search }),
      c("forward", "Go forward", () => this.forward(), { shortcut: KEY.forward, icon: "", disabled: !tab.fwd.length }),
      c("up", "Go up to parent folder", () => this.up(), { shortcut: KEY.up, icon: "" }),
      c("refresh", "Refresh", () => this.refresh(), { shortcut: KEY.refresh, icon: "" }),
      c("home", "Go to user folder", () => this.navigate(this.home), { icon: "" }),
      c("address", "Edit address", () => this.toolbar.editAddress(), { shortcut: KEY.address, icon: "" }),
      c("filter", "Filter / search this folder", () => this.toolbar.focusFilter(), { shortcut: KEY.filter, icon: "" }),
      c("new-tab", "New tab", () => this.newTab(s.openTo, true), { shortcut: KEY.newTab, icon: "" }),
      c("close-tab", "Close tab", () => this.closeTab(this.active), { shortcut: KEY.closeTab, icon: "" }),
      c("new-window", "New window", () => this.newWindow(tab.path), { shortcut: KEY.newWindow, icon: "" }),
      c("new-folder", "New folder", () => void this.newFolder(), { shortcut: KEY.newFolder, icon: "", disabled: !real }),
      c("undo", this.ops.undoLabel ? `Undo ${this.ops.undoLabel}` : "Undo", () => void this.undo(), { shortcut: KEY.undo, icon: "", disabled: !this.ops.undoLabel }),
      c("redo", this.ops.redoLabel ? `Redo ${this.ops.redoLabel}` : "Redo", () => void this.redo(), { shortcut: KEY.redo, icon: "", disabled: !this.ops.redoLabel }),
      c("select-all", "Select all", () => this.selectAll(), { shortcut: KEY.selectAll, icon: "" }),
      c("select-none", "Select none", () => this.clearSelection(), { icon: "" }),
      c("invert", "Invert selection", () => this.invertSelection(), { icon: "" }),
      c("preview", "Toggle preview pane", () => this.togglePane("preview"), { shortcut: KEY.preview, icon: "", hint: onOff(s.pane === "preview") }),
      c("details-pane", "Toggle details pane", () => this.togglePane("details"), { shortcut: KEY.details, icon: "", hint: onOff(s.pane === "details") }),
      c("nav-pane", "Toggle navigation pane", () => this.applySettings({ navOn: !s.navOn }), { icon: "", hint: onOff(s.navOn) }),
      ...VIEWS.map((v) => c("view-" + v.label, `View: ${v.label}`, () => this.setView(v.mode, v.px || undefined), { shortcut: v.key, icon: v.icon })),
      c("zoom-in", "Bigger view", () => this.zoom(1), { shortcut: KEY.zoomIn, icon: "" }),
      c("zoom-out", "Smaller view", () => this.zoom(-1), { shortcut: KEY.zoomOut, icon: "" }),
      c("zoom-reset", "Reset view size", () => this.zoomReset(), { shortcut: KEY.zoomReset, icon: "" }),
      ...DENSITY_LABEL.map((l, i) => c("density-" + i, `Row height: ${l}`, () => this.setDensity(i), { icon: s.density === i ? "" : "" })),
      ...keys.map((k) => c("sort-" + k, `Sort by ${SORT_LABEL[k]}`, () => this.setSort(k, tab.sortAsc), { icon: tab.sortKey === k ? "" : "" })),
      c("sort-asc", "Sort ascending", () => this.setSort(tab.sortKey, true), { icon: tab.sortAsc ? "" : "" }),
      c("sort-desc", "Sort descending", () => this.setSort(tab.sortKey, false), { icon: !tab.sortAsc ? "" : "" }),
      ...groups.map((g) => c("group-" + g, g === "none" ? "Don't group" : `Group by ${GROUP_LABEL[g]}`, () => this.setGroup(g), { icon: tab.groupBy === g ? "" : "" })),
      c("hidden", "Toggle hidden files", () => this.applySettings({ showHidden: !s.showHidden }), { icon: "", hint: onOff(s.showHidden) }),
      c("ext", "Toggle file name extensions", () => this.applySettings({ showExt: !s.showExt }), { icon: "", hint: onOff(s.showExt) }),
      c("checks", "Toggle item check boxes", () => this.applySettings({ checkboxes: !s.checkboxes }), { icon: "", hint: onOff(s.checkboxes) }),
      c("folder-sizes", "Toggle folder sizes", () => this.toggleFolderSizes(), { icon: "", hint: onOff(s.folderSizes) }),
      c("thumbs", "Toggle thumbnails", () => this.applySettings({ thumbs: !s.thumbs }), { icon: "", hint: onOff(s.thumbs) }),
      c("icons", "Toggle Lumen icons", () => this.applySettings({ iconSet: s.iconSet === "lumen" ? "windows" : "lumen" }), { icon: "", hint: onOff(s.iconSet === "lumen") }),
      c("ai-sort", "AI Sort selection…", () => this.aiSort(), { shortcut: KEY.aiSort, icon: "", disabled: !real || !sel.length }),
      c("ask-ai", sel.length ? "Ask AI about selection…" : "Ask AI about this folder…", () => this.askAi(), { shortcut: KEY.askAi, icon: "" }),
      c("undo-ai", "Undo last AI sort", () => void undoLastSort(() => this.refresh()), { icon: "" }),
      c("rename", "Rename", () => void this.rename(), { shortcut: KEY.rename, icon: "", disabled: sel.length > 1 || (!sel.length && !this.focusedEntry()) }),
      c("batch-rename", "Batch rename…", () => this.batchRename(), { shortcut: KEY.rename, icon: "", disabled: !this.canBatchRename(sel) }),
      c("compress", "Compress to ZIP file", () => void this.compress(sel), { icon: "", disabled: !sel.length || !real }),
      c("duplicates", "Find duplicates…", () => this.findDuplicates(), { icon: "" }),
      c("disk-usage", "Disk usage…", () => this.diskUsage(), { icon: "" }),
      c("terminal", "Open terminal here", () => this.openTerminalAt(), { shortcut: KEY.terminal, icon: "" }),
      c("vscode", "Open in VS Code", () => this.openVscodeAt(), { shortcut: KEY.vscode, icon: "" }),
      c("properties", sel.length ? "Properties" : "Folder properties", () => this.properties(), { shortcut: KEY.properties, icon: "" }),
      c("quick-props", "Quick properties (Lumen)", () => showProperties(sel.length ? sel : [placeEntry(this.currentDir())], this.sizes), { icon: "", disabled: this.onPage && !sel.length }),
      c("copy-path", sel.length ? "Copy path" : "Copy folder path", () => (sel.length ? this.copyPaths() : void copyText(this.currentDir()).then(() => toast("Path copied"))), { shortcut: sel.length ? KEY.copyPath : undefined, icon: "" }),
      c("explorer", "Open in Windows Explorer", () => this.openExternal(this.currentDir()), { icon: "", disabled: isPage(this.currentDir()) }),
      c("pin", "Pin this folder to Quick access", () => void this.pin(tab.path), { icon: "", disabled: !real }),
      c("options", "Folder options", () => this.openOptions(), { icon: "" }),
    ];
  }

  // ================================================================ keyboard

  private installKeys(): void {
    const nav = (dir: Parameters<FileList["move"]>[1]) => (e: KeyboardEvent) => {
      if (this.onPage) return false;
      const i = this.list.move(this.focusedIndex(), dir);
      if (i < 0) return;
      this.focusTo(i, e.shiftKey ? "range" : e.ctrlKey ? "focus" : "replace");
    };
    const navKeys = (key: string, dir: Parameters<FileList["move"]>[1]): Binding => ({
      keys: [key, "shift+" + key, "ctrl+" + key, "ctrl+shift+" + key],
      run: nav(dir),
    });
    /** Shift + a digit arrives as its symbol on many layouts. */
    const digits = "!@#$%^&*";
    const bindings: Binding[] = [
      // tabs & global
      { keys: "ctrl+t", global: true, run: () => this.newTab(this.settings.openTo, true) },
      { keys: "ctrl+n", global: true, run: () => this.newWindow(this.active.path) },
      { keys: ["ctrl+w", "ctrl+f4"], global: true, run: () => this.closeTab(this.active) },
      { keys: "ctrl+tab", global: true, run: () => this.cycleTab(1) },
      { keys: "ctrl+shift+tab", global: true, run: () => this.cycleTab(-1) },
      ...Array.from({ length: 9 }, (_, i): Binding => ({
        keys: `ctrl+${i + 1}`,
        global: true,
        run: () => {
          const t = i === 8 ? this.tabs[this.tabs.length - 1] : this.tabs[i];
          if (t) this.activate(t);
        },
      })),
      ...VIEWS.map((v, i): Binding => ({ keys: [`ctrl+shift+${i + 1}`, `ctrl+shift+${digits[i]}`], global: true, run: () => this.setView(v.mode, v.px || undefined) })),
      { keys: ["ctrl+l", "alt+d"], global: true, run: () => this.toolbar.editAddress() },
      { keys: "f4", global: true, run: () => this.toolbar.showHistory() },
      { keys: ["ctrl+f", "ctrl+e", "f3"], global: true, run: () => this.toolbar.focusFilter() },
      { keys: ["alt+p", "ctrl+p"], global: true, run: () => this.togglePane("preview") },
      { keys: "alt+shift+p", global: true, run: () => this.togglePane("details") },
      { keys: ["f5", "ctrl+r"], global: true, run: () => this.refresh() },
      { keys: "alt+arrowleft", global: true, run: () => this.back() },
      { keys: "alt+arrowright", global: true, run: () => this.forward() },
      { keys: "alt+arrowup", global: true, run: () => this.up() },
      { keys: "f6", global: true, run: () => this.cycleFocus() },
      { keys: "f11", global: true, run: () => void this.toggleFullscreen() },
      { keys: "ctrl+shift+n", global: true, run: () => void this.newFolder() },
      { keys: "ctrl+shift+a", global: true, run: () => this.aiSort() },
      { keys: ["ctrl+k", "ctrl+shift+p"], global: true, run: () => this.openPalette() },
      { keys: "ctrl+`", global: true, run: () => this.openTerminalAt() },
      { keys: "ctrl+shift+e", global: true, run: () => this.openVscodeAt() },
      { keys: "ctrl+shift+q", global: true, run: () => this.askAi() },
      { keys: "alt+enter", run: () => this.properties() },
      { keys: ["ctrl+=", "ctrl++", "ctrl+shift++", "ctrl+shift+="], run: () => this.zoom(1) },
      { keys: ["ctrl+-", "ctrl+shift+_"], run: () => this.zoom(-1) },
      { keys: "ctrl+0", run: () => this.zoomReset() },
      { keys: "ctrl+z", run: () => void this.undo() },
      { keys: ["ctrl+y", "ctrl+shift+z"], run: () => void this.redo() },
      // list
      { keys: "backspace", run: () => this.back() },
      { keys: "enter", run: () => { const e = this.focusedEntry() ?? this.selectedEntries()[0]; if (e) this.openEntry(e); } },
      { keys: "ctrl+enter", run: () => { const e = this.focusedEntry(); if (e?.isDir) this.newTab(e.path, true); } },
      { keys: "shift+enter", run: () => { const e = this.focusedEntry(); if (e?.isDir) this.newWindow(e.path); } },
      { keys: "f2", run: () => (this.selectedEntries().length >= 2 ? this.batchRename() : void this.rename()) },
      {
        keys: "space",
        run: (e) => {
          if (this.typeBuf) this.typeToSelect(e); // a space inside a type-ahead name
          else if (!e.repeat) this.quickLook();
        },
      },
      { keys: ["delete", "ctrl+d"], run: () => void this.deleteSelected() },
      { keys: "shift+delete", run: () => void this.deleteSelected(true) },
      { keys: "ctrl+a", run: () => this.selectAll() },
      { keys: ["ctrl+c", "ctrl+insert"], run: () => this.toClipboard("copy") },
      { keys: "ctrl+x", run: () => this.toClipboard("cut") },
      { keys: ["ctrl+v", "shift+insert"], run: () => void this.paste() },
      { keys: "ctrl+shift+c", run: () => this.copyPaths() },
      {
        keys: "shift+f10",
        run: () => {
          const sel = this.selectedEntries();
          const r = (this.onPage ? this.pages.el : this.list.elementFor(this.focusedIndex()) ?? this.list.viewport).getBoundingClientRect();
          const at = { x: r.left + 40, y: r.top + Math.min(24, r.height) };
          if (this.inBin || (!sel.length && !this.writable)) return;
          void this.nativeMenu(sel.map((e) => e.path), at);
        },
      },
      {
        keys: "escape",
        run: () => {
          if (this.inSearch) this.exitSearch();
          else if (this.active.filter) this.filterEscape();
          else if (this.clip?.mode === "cut") {
            this.setClip([], "copy");
            void api.clipSet([], false).catch(() => {});
          } else this.clearSelection();
        },
      },
      {
        keys: "ctrl+space",
        run: () => {
          const f = this.focusedEntry();
          if (f && !this.onPage) this.toggleKey(this.keyOf(f));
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

  /** F6: address bar -> navigation pane -> files. */
  private cycleFocus(): void {
    const a = document.activeElement;
    if (this.sidebar.el.contains(a)) this.focusContent();
    else if (a instanceof HTMLInputElement) this.sidebar.focus();
    else this.toolbar.editAddress();
  }

  private async toggleFullscreen(): Promise<void> {
    const win = getCurrentWindow();
    const on = !(await win.isFullscreen());
    await win.setFullscreen(on);
    document.body.classList.toggle("fullscreen", on);
  }

  private typeToSelect(e: KeyboardEvent): void {
    if (this.onPage || e.ctrlKey || e.altKey || e.metaKey || e.key.length !== 1) return;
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
