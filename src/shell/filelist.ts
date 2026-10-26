// Virtualized file list (details rows or grid tiles). Renders only the visible window plus a
// small overscan into a fixed pool of recycled elements. Lines are mapped to pool slots by
// `line % poolSize`, so scrolling by one line rebinds exactly one element.

import { api, type Entry } from "../api";
import { kindOf, KIND_LABEL } from "../kinds";
import { iconId, setIcon } from "../ui/icons";
import { el, formatDate, formatSize } from "../ui/common";
import { dirname, pathKey } from "./paths";
import { isHeader, type GroupHeader, type Row, type SortKey } from "./sort";
import { load, save } from "./store";

export type ViewMode = "details" | "grid";

export interface ListCallbacks {
  isSelected(e: Entry): boolean;
  isFocused(e: Entry): boolean;
  isCut(e: Entry): boolean;
  isDropTarget(e: Entry): boolean;
  /** Row index or -1 for empty space. */
  onPointerDown(i: number, ev: PointerEvent): void;
  onOpen(i: number): void;
  onMiddle(i: number): void;
  onContext(i: number, ev: MouseEvent): void;
  onToggleGroup(h: GroupHeader): void;
  onSort(key: SortKey): void;
  /** Size column text for a folder ("" when unknown / disabled). */
  folderSizeText(e: Entry): string;
  /** The on-screen row range changed (debounced; scroll, resize, new rows). */
  onVisibleChange(): void;
  /** Ctrl+wheel over the list: +1 bigger, -1 smaller. */
  onZoom(dir: 1 | -1): void;
}

interface Slot extends HTMLDivElement {
  _line: number;
  _row: Row | null;
}
interface DetailCells {
  icon: HTMLSpanElement;
  name: HTMLSpanElement;
  kind: HTMLSpanElement;
  date: HTMLSpanElement;
  size: HTMLSpanElement;
}
interface Tile extends HTMLDivElement {
  _i: number;
  _row: Entry | null;
  _pic: HTMLSpanElement;
  _glyph: HTMLSpanElement;
  _img: HTMLImageElement | null;
  /** Current thumbnail URL ("" = none) and its failure key. */
  _src: string;
  _key: string;
  _loaded: boolean;
  /** A load already failed once (503 = queue full is transient): one retry left. */
  _retried: boolean;
  _retryTimer: number;
  _name: HTMLSpanElement;
}
interface GridLine extends Slot {
  _hdr: HTMLDivElement;
  _tiles: Tile[];
}

const OVERSCAN = 6;
const GRID_HDR_H = 34;
const GRID_PAD = 10;
const TILE_MARGIN = 8;
/** Grid tile widths (px) for the zoom steps. */
export const TILE_STEPS = [96, 128, 160, 208, 256];
/** Details row heights for compact / normal / comfy. */
export const ROW_HEIGHTS = [24, 28, 34];
export const DENSITY_LABEL = ["Compact", "Normal", "Comfortable"];
const VISIBLE_DEBOUNCE = 150;

/** Paths whose shell thumbnail 404'd (no handler): never refetched this session. */
const thumbFailed = new Set<string>();
const THUMB_FAIL_MAX = 5000;
function rememberThumbFailure(key: string): void {
  if (thumbFailed.size >= THUMB_FAIL_MAX) thumbFailed.delete(thumbFailed.values().next().value as string);
  thumbFailed.add(key);
}

const COLS_DEFAULT = { kind: 120, date: 170, size: 90, folder: 280 };
type ColKey = keyof typeof COLS_DEFAULT;

export class FileList {
  readonly el: HTMLDivElement;
  readonly viewport: HTMLDivElement;
  private header: HTMLDivElement;
  private sizer: HTMLDivElement;
  private overlay: HTMLDivElement;
  private rows: Row[] = [];
  private mode: ViewMode = "details";
  private search = false;
  private thumbs = false;
  private rowH = 28;
  private viewH = 0;
  private viewW = 0;
  private pool: Slot[] = [];
  private raf = 0;
  private cols = load<Record<ColKey, number>>("cols", { ...COLS_DEFAULT });

  // grid layout
  private perLine = 1;
  /** start row index of each grid line; length = lineCount + 1 */
  private lineStart = new Int32Array(1);
  /** top offset of each grid line; length = lineCount + 1 */
  private lineTop = new Float64Array(1);
  private lineCount = 0;

  private sortKey: SortKey = "name";
  private sortAsc = true;

  // grid tile geometry (zoomable)
  private tileW = TILE_STEPS[1] + TILE_MARGIN;
  private tileH = 0;
  private thumbPx = 128;
  private hud: HTMLDivElement;
  private hudTimer = 0;
  private wheelAcc = 0;
  private wheelTimer = 0;
  private visKey = "";
  private visTimer = 0;

  constructor(private cb: ListCallbacks) {
    this.header = el("div", { class: "list-head" });
    this.sizer = el("div", { class: "list-sizer" });
    this.overlay = el("div", { class: "list-overlay" });
    this.hud = el("div", { class: "zoom-hud", "aria-live": "polite" });
    this.viewport = el("div", { class: "list-viewport", tabindex: 0 }, this.sizer);
    this.el = el("div", { class: "filelist" }, this.header, this.viewport, this.overlay, this.hud);
    this.applyCols();
    this.applyTileSize(TILE_STEPS[1]);
    this.buildHeader();

    this.viewport.addEventListener("scroll", () => this.schedule(), { passive: true });
    new ResizeObserver(() => this.measure()).observe(this.viewport);

    // One delegated listener per event type.
    this.viewport.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      const t = ev.target as HTMLElement;
      // header row toggles groups; nothing else to do
      const hdr = this.headerAt(t);
      if (hdr) { this.cb.onToggleGroup(hdr); return; }
      // ignore scrollbar clicks
      if (t === this.viewport && ev.offsetX >= this.viewport.clientWidth) return;
      this.cb.onPointerDown(this.indexAt(t), ev);
    });
    this.viewport.addEventListener("dblclick", (ev) => {
      const i = this.indexAt(ev.target as HTMLElement);
      if (i >= 0) this.cb.onOpen(i);
    });
    this.viewport.addEventListener("mousedown", (ev) => {
      if (ev.button === 1) ev.preventDefault(); // no autoscroll
    });
    this.viewport.addEventListener("auxclick", (ev) => {
      if (ev.button !== 1) return;
      const i = this.indexAt(ev.target as HTMLElement);
      if (i >= 0) this.cb.onMiddle(i);
    });
    this.viewport.addEventListener(
      "wheel",
      (ev) => {
        if (!ev.ctrlKey) return;
        ev.preventDefault(); // never page-zoom the WebView
        clearTimeout(this.wheelTimer);
        this.wheelTimer = window.setTimeout(() => (this.wheelAcc = 0), 250);
        // touchpads send many small deltas; one wheel notch is ~100
        this.wheelAcc += ev.deltaMode === 0 ? ev.deltaY : ev.deltaY * 40;
        if (Math.abs(this.wheelAcc) < 50) return;
        const dir = this.wheelAcc < 0 ? 1 : -1;
        this.wheelAcc = 0;
        this.cb.onZoom(dir);
      },
      { passive: false },
    );
    this.viewport.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      if (this.headerAt(ev.target as HTMLElement)) return;
      this.cb.onContext(this.indexAt(ev.target as HTMLElement), ev);
    });
  }

  // ---------------------------------------------------------------- public API

  setRows(rows: Row[], scrollTop?: number): void {
    this.rows = rows;
    this.visKey = "";
    this.relayout();
    if (scrollTop !== undefined) this.viewport.scrollTop = scrollTop;
    this.invalidate();
  }

  getRows(): Row[] {
    return this.rows;
  }

  setMode(mode: ViewMode, search: boolean, thumbs: boolean): void {
    const changed = mode !== this.mode || search !== this.search;
    const thumbsChanged = thumbs !== this.thumbs;
    this.mode = mode;
    this.search = search;
    this.thumbs = thumbs;
    this.el.classList.toggle("grid", mode === "grid");
    this.el.classList.toggle("details", mode === "details");
    this.el.classList.toggle("search", search);
    if (changed) this.buildHeader();
    if (changed || (thumbsChanged && mode === "grid")) {
      this.resetPool();
      this.relayout();
    }
    if (changed || thumbsChanged) this.invalidate();
  }

  /** Grid tile width in px (one of TILE_STEPS). Keeps the top visible item in place. */
  setTileSize(px: number): void {
    const anchor = this.mode === "grid" ? this.topRow() : -1;
    this.applyTileSize(px);
    if (this.mode !== "grid") return;
    this.resetPool();
    this.perLine = 0; // force a line rebuild for the new width
    this.relayout();
    if (anchor >= 0) this.viewport.scrollTop = Math.max(0, this.topOf(this.lineOf(anchor)) - GRID_PAD);
    this.invalidate();
  }

  /** Details row height in px (one of ROW_HEIGHTS). */
  setRowHeight(px: number): void {
    const anchor = this.mode === "details" ? this.topRow() : -1;
    this.el.style.setProperty("--row-h", px + "px");
    if (px === this.rowH) return;
    this.rowH = px;
    if (this.mode !== "details") return;
    this.relayout();
    if (anchor >= 0) this.viewport.scrollTop = anchor * px;
    this.invalidate();
  }

  /** Brief centered indicator (zoom level). Lives inside the list, not on <body>. */
  showHud(text: string): void {
    this.hud.textContent = text;
    this.hud.classList.add("on");
    clearTimeout(this.hudTimer);
    this.hudTimer = window.setTimeout(() => this.hud.classList.remove("on"), 900);
  }

  /** Entries currently on screen (no overscan). */
  visibleEntries(): Entry[] {
    const n = this.lineCount;
    if (!n || !this.viewH) return [];
    const top = this.viewport.scrollTop;
    const a = Math.min(n - 1, this.lineAtY(top));
    const b = Math.min(n - 1, this.lineAtY(top + this.viewH));
    const from = this.mode === "details" ? a : this.lineStart[a];
    const to = this.mode === "details" ? b + 1 : this.lineStart[b + 1];
    const out: Entry[] = [];
    for (let i = from; i < to && i < this.rows.length; i++) {
      const r = this.rows[i];
      if (!isHeader(r)) out.push(r);
    }
    return out;
  }

  /** Re-renders the size cell of bound folder rows (folder sizes arrived). */
  refreshSizes(): void {
    if (this.mode !== "details") return;
    for (const s of this.pool) {
      const r = s._row;
      if (r && !isHeader(r) && r.isDir) setText((s as unknown as { _c: DetailCells })._c.size, this.cb.folderSizeText(r));
    }
  }

  private topRow(): number {
    if (!this.lineCount) return -1;
    const l = Math.min(this.lineCount - 1, this.lineAtY(this.viewport.scrollTop + (this.mode === "grid" ? GRID_PAD : 0)));
    return this.mode === "details" ? l : this.lineStart[l];
  }

  private applyTileSize(px: number): void {
    const thumbH = Math.round(px * 0.62);
    this.tileW = px + TILE_MARGIN;
    this.tileH = thumbH + 52 + TILE_MARGIN; // padding 8+6, gap 6, two label lines 32
    const s = this.el.style;
    s.setProperty("--tile-w", px + "px");
    s.setProperty("--thumb-h", thumbH + "px");
    // shell thumbnails come in a few cached sizes; ask for the smallest that stays sharp
    const want = px * (window.devicePixelRatio || 1);
    this.thumbPx = want <= 64 ? 64 : want <= 128 ? 128 : 256;
  }

  setSort(key: SortKey, asc: boolean): void {
    this.sortKey = key;
    this.sortAsc = asc;
    for (const h of this.header.querySelectorAll<HTMLElement>("[data-sort]")) {
      const on = h.dataset.sort === key;
      h.classList.toggle("sorted", on);
      h.dataset.dir = on ? (asc ? "asc" : "desc") : "";
    }
  }

  /** Overlay message (loading / error / empty). */
  setOverlay(node: Node | null): void {
    this.overlay.replaceChildren();
    if (node) this.overlay.append(node);
    this.overlay.classList.toggle("on", !!node);
  }

  get scrollTop(): number {
    return this.viewport.scrollTop;
  }

  focus(): void {
    this.viewport.focus({ preventScroll: true });
  }

  /** Re-applies selection/focus/cut classes on bound elements only. */
  refreshClasses(): void {
    for (const s of this.pool) {
      if (this.mode === "details") {
        const r = s._row;
        if (r && !isHeader(r)) this.applyState(s, r);
      } else {
        for (const t of (s as GridLine)._tiles) if (t._row) this.applyState(t, t._row);
      }
    }
  }

  /** Forces every visible element to rebind (data changed). */
  invalidate(): void {
    for (const s of this.pool) s._line = -1;
    this.render();
  }

  indexOfRow(r: Row): number {
    return this.rows.indexOf(r);
  }

  /** Scrolls so that row `i` is fully visible. */
  ensureVisible(i: number): void {
    if (i < 0 || i >= this.rows.length) return;
    const line = this.lineOf(i);
    const top = this.topOf(line);
    const h = this.heightOf(line);
    const vp = this.viewport;
    if (top < vp.scrollTop) vp.scrollTop = top - (this.mode === "grid" ? GRID_PAD : 0);
    else if (top + h > vp.scrollTop + this.viewH) vp.scrollTop = top + h - this.viewH + (this.mode === "grid" ? GRID_PAD : 0);
  }

  /** Keyboard movement: returns the target entry row index (never a header). */
  move(from: number, dir: "up" | "down" | "left" | "right" | "pageup" | "pagedown" | "home" | "end"): number {
    const n = this.rows.length;
    if (!n) return -1;
    if (dir === "home") return this.nextEntry(0, 1);
    if (dir === "end") return this.nextEntry(n - 1, -1);
    if (from < 0 || from >= n) return this.nextEntry(0, 1);

    if (this.mode === "details") {
      if (dir === "left" || dir === "right") return from;
      const page = Math.max(1, Math.floor(this.viewH / this.rowH) - 1);
      const step = dir === "up" ? -1 : dir === "down" ? 1 : dir === "pageup" ? -page : page;
      const target = Math.max(0, Math.min(n - 1, from + step));
      return this.nextEntry(target, step < 0 ? -1 : 1, from);
    }
    // grid
    if (dir === "left") return this.nextEntry(Math.max(0, from - 1), -1, from);
    if (dir === "right") return this.nextEntry(Math.min(n - 1, from + 1), 1, from);
    const line = this.lineOf(from);
    const col = from - this.lineStart[line];
    const visibleLines = Math.max(1, Math.floor(this.viewH / this.tileH) - 1);
    let steps = dir === "up" || dir === "down" ? 1 : visibleLines;
    const d = dir === "up" || dir === "pageup" ? -1 : 1;
    let l = line;
    while (steps > 0) {
      const nl = l + d;
      if (nl < 0 || nl >= this.lineCount) break;
      l = nl;
      if (!this.isHeaderLine(l)) steps--;
    }
    if (this.isHeaderLine(l)) return from;
    const end = this.lineStart[l + 1] - 1;
    return Math.min(this.lineStart[l] + col, end);
  }

  /** Row index under a viewport-relative point, or -1. */
  indexAtElement(t: Element | null): number {
    return t instanceof HTMLElement && this.viewport.contains(t) ? this.indexAt(t) : -1;
  }

  /** The bound DOM element for a row, if rendered (for drop highlighting). */
  elementFor(i: number): HTMLElement | null {
    if (this.mode === "details") {
      for (const s of this.pool) if (s._line === i) return s;
      return null;
    }
    for (const s of this.pool) for (const t of (s as GridLine)._tiles) if (t._i === i && t._row) return t;
    return null;
  }

  // -------------------------------------------------------------- internals

  private schedule(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  private measure(): void {
    const w = this.viewport.clientWidth;
    const h = this.viewport.clientHeight;
    const rh = parseFloat(getComputedStyle(this.el).getPropertyValue("--row-h")) || 28;
    const widthChanged = w !== this.viewW;
    this.viewW = w;
    this.viewH = h;
    if (rh !== this.rowH || (this.mode === "grid" && widthChanged)) {
      this.rowH = rh;
      this.relayout();
    }
    this.invalidate();
  }

  private relayout(): void {
    if (this.mode === "details") {
      this.lineCount = this.rows.length;
      this.sizer.style.height = Math.round(this.lineCount * this.rowH) + "px";
      return;
    }
    // grid: tiles per line follow the viewport width
    const w = this.viewport.clientWidth;
    if (w) {
      const fit = Math.max(1, Math.floor((w - GRID_PAD * 2) / this.tileW));
      if (fit !== this.perLine) {
        this.perLine = fit;
        this.resetPool();
      }
    }
    // break rows into lines (headers on their own line, tiles wrap per group)
    const per = this.perLine;
    const rows = this.rows;
    const starts: number[] = [];
    let run = 0;
    for (let i = 0; i < rows.length; i++) {
      if (isHeader(rows[i])) {
        starts.push(i);
        run = 0;
      } else {
        if (run % per === 0) starts.push(i);
        run++;
      }
    }
    const count = starts.length;
    this.lineStart = new Int32Array(count + 1);
    this.lineTop = new Float64Array(count + 1);
    let top = GRID_PAD;
    for (let l = 0; l < count; l++) {
      this.lineStart[l] = starts[l];
      this.lineTop[l] = top;
      top += isHeader(rows[starts[l]]) ? GRID_HDR_H : this.tileH;
    }
    this.lineStart[count] = rows.length;
    this.lineTop[count] = top;
    this.lineCount = count;
    this.sizer.style.height = Math.round(top + GRID_PAD) + "px";
  }

  private isHeaderLine(l: number): boolean {
    return isHeader(this.rows[this.lineStart[l]]);
  }

  private topOf(line: number): number {
    return this.mode === "details" ? line * this.rowH : this.lineTop[line];
  }
  private heightOf(line: number): number {
    if (this.mode === "details") return this.rowH;
    return this.lineTop[line + 1] - this.lineTop[line];
  }
  private lineOf(i: number): number {
    if (this.mode === "details") return i;
    // binary search lineStart
    let lo = 0, hi = this.lineCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStart[mid] <= i) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  private lineAtY(y: number): number {
    if (this.mode === "details") return Math.floor(y / this.rowH);
    let lo = 0, hi = this.lineCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineTop[mid] <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private nextEntry(i: number, d: 1 | -1, fallback = -1): number {
    const n = this.rows.length;
    for (let k = i; k >= 0 && k < n; k += d) if (!isHeader(this.rows[k])) return k;
    // nothing in that direction: try the other way from i
    for (let k = i; k >= 0 && k < n; k -= d) if (!isHeader(this.rows[k])) return fallback >= 0 && k !== i ? fallback : k;
    return fallback;
  }

  private resetPool(): void {
    for (const s of this.pool) {
      if ((s as GridLine)._tiles) this.clearTiles(s as GridLine); // abort thumbnail loads
      s.remove();
    }
    this.pool = [];
  }

  private ensurePool(size: number): void {
    while (this.pool.length < size) {
      const s = this.mode === "details" ? this.makeRow() : this.makeLine();
      s._line = -1;
      this.pool.push(s);
      this.sizer.append(s);
    }
    // pool slots are addressed modulo size, so after growth all must rebind
  }

  private render(): void {
    const count = this.lineCount;
    if (!this.viewH) {
      // ResizeObserver hasn't reported yet (first frame / hidden window): measure directly
      this.viewH = this.viewport.clientHeight;
      if (!this.viewH) return;
    }
    const top = this.viewport.scrollTop;
    const avgH = this.mode === "details" ? this.rowH : this.tileH;
    const need = Math.ceil(this.viewH / Math.min(avgH, this.mode === "grid" ? GRID_HDR_H : avgH)) + OVERSCAN * 2 + 1;
    if (this.pool.length < need) {
      this.ensurePool(need);
      for (const s of this.pool) s._line = -1;
    }
    const size = this.pool.length;
    let first = Math.max(0, this.lineAtY(top) - OVERSCAN);
    let last = Math.min(count - 1, this.lineAtY(top + this.viewH) + OVERSCAN);
    if (last - first + 1 > size) last = first + size - 1;

    for (let l = first; l <= last; l++) {
      const s = this.pool[l % size];
      if (s._line !== l) this.bind(s, l);
    }
    // hide slots bound to lines outside the window
    for (const s of this.pool) {
      if (s._line < first || s._line > last) {
        if (s._line !== -2) {
          s._line = -2;
          s._row = null;
          s.style.display = "none";
          if (this.mode === "grid") this.clearTiles(s as GridLine);
        }
      }
    }
    this.noteVisible(top);
  }

  /** Fires onVisibleChange (debounced) when the on-screen range moves. */
  private noteVisible(top: number): void {
    const a = this.lineAtY(top);
    const b = this.lineAtY(top + this.viewH);
    const key = `${this.mode}:${this.lineCount}:${a}:${b}:${this.rows.length}`;
    if (key === this.visKey) return;
    this.visKey = key;
    clearTimeout(this.visTimer);
    this.visTimer = window.setTimeout(() => this.cb.onVisibleChange(), VISIBLE_DEBOUNCE);
  }

  private bind(s: Slot, line: number): void {
    s._line = line;
    s.style.display = "";
    s.style.transform = `translateY(${this.topOf(line)}px)`;
    if (this.mode === "details") this.bindRow(s, this.rows[line]);
    else this.bindLine(s as GridLine, line);
  }

  // ---- details rows

  private makeRow(): Slot {
    const icon = el("span", { class: "c-icon" });
    const name = el("span", { class: "c-name" });
    const kind = el("span", { class: "c-kind" });
    const date = el("span", { class: "c-date" });
    const size = el("span", { class: "c-size" });
    const s = el("div", { class: "row" }, icon, name, kind, date, size) as Slot;
    (s as unknown as { _c: DetailCells })._c = { icon, name, kind, date, size };
    return s;
  }

  private bindRow(s: Slot, r: Row): void {
    s._row = r;
    const c = (s as unknown as { _c: DetailCells })._c;
    if (isHeader(r)) {
      s.className = "row hdr" + (r.collapsed ? " collapsed" : "");
      delete c.icon.dataset.ico;
      setText(c.icon, r.collapsed ? "▸" : "▾");
      setText(c.name, r.label);
      setText(c.kind, `${r.count.toLocaleString()} item${r.count === 1 ? "" : "s"}`);
      setText(c.date, "");
      setText(c.size, r.bytes ? formatSize(r.bytes) : "");
      return;
    }
    const k = kindOf(r.ext, r.isDir);
    s.className = "row" + (r.isDir ? " dir" : "") + (r.hidden ? " hidden-entry" : "");
    setIcon(c.icon, iconId(r.ext, r.isDir, r.name));
    setText(c.name, r.name);
    if (this.search) setText(c.kind, dirname(r.path));
    else setText(c.kind, r.isDir ? "Folder" : r.ext ? `${r.ext.toUpperCase()} · ${KIND_LABEL[k].replace(/s$/, "")}` : KIND_LABEL[k].replace(/s$/, ""));
    setText(c.date, formatDate(r.modified));
    setText(c.size, r.isDir ? this.cb.folderSizeText(r) : formatSize(r.size));
    c.name.title = r.name;
    if (this.search) c.kind.title = dirname(r.path);
    this.applyState(s, r);
  }

  private applyState(node: HTMLElement, e: Entry): void {
    const cl = node.classList;
    cl.toggle("sel", this.cb.isSelected(e));
    cl.toggle("focus", this.cb.isFocused(e));
    cl.toggle("cut", this.cb.isCut(e));
    cl.toggle("drop", this.cb.isDropTarget(e));
  }

  // ---- grid lines

  private makeLine(): GridLine {
    const hdr = el("div", { class: "gline-hdr" });
    const s = el("div", { class: "gline" }, hdr) as GridLine;
    s._hdr = hdr;
    s._tiles = [];
    for (let i = 0; i < this.perLine; i++) {
      const glyph = el("span", { class: "t-glyph" });
      const pic = el("span", { class: "t-pic" }, glyph);
      const name = el("span", { class: "t-name" });
      const t = el("div", { class: "tile" }, pic, name) as Tile;
      t._i = -1;
      t._row = null;
      t._pic = pic;
      t._glyph = glyph;
      t._img = null;
      t._src = "";
      t._key = "";
      t._loaded = false;
      t._retried = false;
      t._retryTimer = 0;
      t._name = name;
      s._tiles.push(t);
      s.append(t);
    }
    return s;
  }

  private clearTiles(s: GridLine): void {
    for (const t of s._tiles) this.clearTile(t);
  }

  private bindLine(s: GridLine, line: number): void {
    const start = this.lineStart[line];
    const end = this.lineStart[line + 1];
    const first = this.rows[start];
    s.style.height = this.heightOf(line) + "px";
    if (isHeader(first)) {
      s._row = first;
      s.className = "gline is-hdr" + (first.collapsed ? " collapsed" : "");
      s._hdr.textContent = "";
      s._hdr.append(
        el("span", { class: "chev" }, first.collapsed ? "▸" : "▾"),
        el("span", { class: "g-label" }, first.label),
        el("span", { class: "g-count" }, `${first.count.toLocaleString()}${first.bytes ? " · " + formatSize(first.bytes) : ""}`),
      );
      this.clearTiles(s);
      for (const t of s._tiles) t.style.display = "none";
      return;
    }
    s._row = null;
    s.className = "gline";
    for (let k = 0; k < s._tiles.length; k++) {
      const t = s._tiles[k];
      const i = start + k;
      if (i >= end) {
        if (t._row) this.clearTile(t);
        t.style.display = "none";
        continue;
      }
      t.style.display = "";
      const e = this.rows[i] as Entry;
      t._i = i;
      if (t._row !== e) this.bindTile(t, e);
      this.applyState(t, e);
    }
  }

  private clearTile(t: Tile): void {
    t._row = null;
    t._i = -1;
    this.dropThumb(t);
  }

  /** Cancels any thumbnail load (frees decoded memory) and shows the SVG icon. */
  private dropThumb(t: Tile): void {
    if (t._img && t._src) t._img.removeAttribute("src");
    t._src = "";
    t._key = "";
    t._loaded = false;
    t._retried = false;
    clearTimeout(t._retryTimer);
    t.classList.remove("has-thumb");
  }

  private thumbImg(t: Tile): HTMLImageElement {
    if (t._img) return t._img;
    const img = el("img", { class: "t-thumb", loading: "lazy", decoding: "async", draggable: "false", alt: "" });
    img.addEventListener("load", () => {
      if (!t._src || img.getAttribute("src") !== t._src) return; // recycled meanwhile
      t._loaded = true;
      t.classList.add("has-thumb");
    });
    img.addEventListener("error", () => {
      const src = t._src;
      if (!src || img.getAttribute("src") !== src) return;
      if (!t._retried) {
        // can't see the status: 503 (busy) is transient, so retry once before giving up
        t._retried = true;
        clearTimeout(t._retryTimer);
        t._retryTimer = window.setTimeout(() => {
          if (t._src !== src) return; // recycled meanwhile
          img.removeAttribute("src");
          img.src = src;
        }, 1500);
        return;
      }
      rememberThumbFailure(t._key); // 404 twice = no thumbnail: keep the icon, never ask again
      this.dropThumb(t);
    });
    t._img = img;
    t._pic.append(img);
    return img;
  }

  private bindTile(t: Tile, e: Entry): void {
    t._row = e;
    setText(t._name, e.name);
    t.title = e.isDir ? e.name : `${e.name}\n${formatSize(e.size)} · ${formatDate(e.modified)}`;
    setIcon(t._glyph, iconId(e.ext, e.isDir, e.name));
    const key = pathKey(e.path) + "|" + e.modified; // an edited file gets another chance
    const src = this.thumbs && !thumbFailed.has(key) ? api.thumbUrl(e.path, this.thumbPx, e.modified) : "";
    if (!src) this.dropThumb(t);
    else if (src !== t._src) {
      // new item (or new size): keep the icon until the thumbnail has decoded
      clearTimeout(t._retryTimer);
      t._retried = false;
      t._loaded = false;
      t._src = src;
      t._key = key;
      this.thumbImg(t).src = src;
    }
    t.className = "tile" + (e.isDir ? " dir" : "") + (e.hidden ? " hidden-entry" : "") + (t._loaded ? " has-thumb" : "");
  }

  // ---- hit testing

  private indexAt(t: HTMLElement): number {
    if (this.mode === "details") {
      const s = t.closest<HTMLElement>(".row") as Slot | null;
      if (!s || !s._row || isHeader(s._row)) return -1;
      return s._line;
    }
    const tile = t.closest<HTMLElement>(".tile") as Tile | null;
    return tile && tile._row ? tile._i : -1;
  }

  private headerAt(t: HTMLElement): GroupHeader | null {
    const s = (this.mode === "details" ? t.closest(".row.hdr") : t.closest(".gline.is-hdr")) as Slot | null;
    return s && s._row && isHeader(s._row) ? s._row : null;
  }

  // ---- column header

  private buildHeader(): void {
    this.header.replaceChildren();
    if (this.mode !== "details") return;
    const mk = (label: string, key: SortKey | null, cls: string, col: ColKey | null) => {
      const h = el("div", { class: "h-cell " + cls }, el("span", { class: "h-label" }, label));
      if (key) {
        h.dataset.sort = key;
        h.addEventListener("click", () => this.cb.onSort(key));
      }
      if (col) {
        const grip = el("span", { class: "h-grip" });
        grip.addEventListener("click", (e) => e.stopPropagation());
        grip.addEventListener("pointerdown", (e) => this.startColResize(e, col, cls === "c-size" ? -1 : 1));
        h.append(grip);
      }
      return h;
    };
    this.header.append(
      el("div", { class: "h-cell c-icon" }),
      mk("Name", "name", "c-name", null),
      this.search ? mk("Folder", null, "c-kind", "folder") : mk("Kind", "kind", "c-kind", "kind"),
      mk("Date modified", "modified", "c-date", "date"),
      mk("Size", "size", "c-size", "size"),
    );
    this.setSort(this.sortKey, this.sortAsc);
  }

  private startColResize(e: PointerEvent, col: ColKey, _sign: number): void {
    e.preventDefault();
    e.stopPropagation();
    const grip = e.target as HTMLElement;
    grip.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = this.cols[col];
    const onMove = (ev: PointerEvent) => {
      // grips sit on the left edge of a column: dragging left widens it
      this.cols[col] = Math.max(60, Math.min(600, startW - (ev.clientX - startX)));
      this.applyCols();
    };
    const onUp = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      save("cols", this.cols);
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
  }

  private applyCols(): void {
    const s = this.el.style;
    s.setProperty("--col-kind", this.cols.kind + "px");
    s.setProperty("--col-date", this.cols.date + "px");
    s.setProperty("--col-size", this.cols.size + "px");
    s.setProperty("--col-folder", this.cols.folder + "px");
  }
}

function setText(n: HTMLElement, s: string): void {
  if (n.textContent !== s) n.textContent = s;
}
