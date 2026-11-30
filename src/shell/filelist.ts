// Virtualized file list: details rows, or tiles for every other view (icons, small icons, list,
// tiles, content). Renders only the visible window plus a small overscan into a fixed pool of
// recycled elements. Lines are mapped to pool slots by `line % poolSize`, so scrolling by one
// line rebinds exactly one element. In the list view lines are columns and scroll sideways.

import { api, type Entry } from "../api";
import { kindOf, KIND_LABEL } from "../kinds";
import { setEntryIcon } from "../ui/icons";
import { el, fl, formatDate, formatKB, formatSize } from "../ui/common";
import { dirname, pathKey } from "./paths";
import { isHeader, type GroupHeader, type Row, type SortKey } from "./sort";
import { load, save } from "./store";
import { displayName, typeName } from "./types";
import { COLS, type ColId, type ViewMode } from "./views";

export interface ListCallbacks {
  isSelected(e: Entry): boolean;
  isFocused(e: Entry): boolean;
  isCut(e: Entry): boolean;
  isDropTarget(e: Entry): boolean;
  /** Row index or -1 for empty space. `onName` = the icon or name was hit (not blank row space). */
  onPointerDown(i: number, ev: PointerEvent, onName: boolean): void;
  onOpen(i: number): void;
  onMiddle(i: number): void;
  onContext(i: number, ev: MouseEvent): void;
  onCheck(i: number): void;
  onCheckAll(): void;
  onToggleGroup(h: GroupHeader): void;
  onGroupClick(h: GroupHeader): void;
  onSort(key: SortKey): void;
  /** Filter arrow of a column header. */
  onColFilter(col: ColId, anchor: HTMLElement): void;
  colFiltered(col: ColId): boolean;
  /** Right-click on the column header. */
  onHeaderMenu(ev: MouseEvent): void;
  onColumns(cols: ColId[]): void;
  /** Size column text for a folder ("" when unknown / disabled). */
  folderSizeText(e: Entry): string;
  /** The on-screen row range changed (debounced; scroll, resize, new rows). */
  onVisibleChange(): void;
  /** Ctrl+wheel over the list: +1 bigger, -1 smaller. */
  onZoom(dir: 1 | -1): void;
  /** Rubber-band selection: rows inside the rectangle right now. */
  onMarquee(rows: number[], phase: "start" | "move" | "end", ev: PointerEvent): void;
}

interface Slot extends HTMLDivElement {
  _line: number;
  _row: Row | null;
}
interface RowSlot extends Slot {
  _cells: HTMLSpanElement[];
  _icon: HTMLSpanElement;
  _name: HTMLSpanElement;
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
  /** Already retried the current URL (it may have been a busy 503). */
  _retried: boolean;
  _retryTimer: number;
  _name: HTMLSpanElement;
  _sub: HTMLSpanElement;
  _sub2: HTMLSpanElement;
}
interface GridLine extends Slot {
  _hdr: HTMLDivElement;
  _tiles: Tile[];
}

const OVERSCAN = 6;
const GRID_HDR_H = 34;
const GRID_PAD = 6;
const ROW_PAD = 4;
const VISIBLE_DEBOUNCE = 150;
/** Views that show thumbnails (the rest are too small). */
const THUMB_MIN = 32;

/** Paths whose shell thumbnail 404'd (no handler): never refetched this session. */
const thumbFailed = new Set<string>();
const THUMB_FAIL_MAX = 5000;
function rememberThumbFailure(key: string): void {
  if (thumbFailed.size >= THUMB_FAIL_MAX) thumbFailed.delete(thumbFailed.values().next().value as string);
  thumbFailed.add(key);
}

/** Lazily loaded property columns: path key -> column -> text. */
const propCache = new Map<string, Map<ColId, string>>();

const ATTR_LETTERS: [number, string][] = [[1, "R"], [2, "H"], [4, "S"], [32, "A"], [2048, "C"], [0x1000, "O"], [0x4000, "E"]];
const attrText = (a: number) => ATTR_LETTERS.filter(([b]) => a & b).map(([, l]) => l).join("");

interface TileGeom {
  w: number;
  h: number;
  icon: number;
}
function geometry(mode: ViewMode, px: number, compact: boolean): TileGeom {
  switch (mode) {
    case "icons": return { w: px <= 48 ? 84 : px + 22, h: px + (px <= 48 ? 52 : 62), icon: px };
    case "small":
    case "list": return { w: 240, h: compact ? 22 : 28, icon: 16 };
    case "tiles": return { w: 250, h: 62, icon: 48 };
    default: return { w: 0, h: 58, icon: 40 };
  }
}

export class FileList {
  readonly el: HTMLDivElement;
  readonly viewport: HTMLDivElement;
  private header: HTMLDivElement;
  private headRow: HTMLDivElement;
  private sizer: HTMLDivElement;
  private overlay: HTMLDivElement;
  private rows: Row[] = [];
  private mode: ViewMode = "details";
  private thumbs = false;
  private rowH = 28;
  private viewH = 0;
  private viewW = 0;
  private pool: Slot[] = [];
  private raf = 0;
  private widths = load<Partial<Record<ColId, number>>>("colw", {});
  private columns: ColId[] = ["name", "modified", "type", "size"];
  private checks = false;

  // tiles
  private iconPx = 96;
  private geom: TileGeom = geometry("icons", 96, false);
  /** Lines are columns that scroll sideways (list view without groups). */
  private horiz = false;
  private perLine = 1;
  /** start row index of each line; length = lineCount + 1 */
  private lineStart = new Int32Array(1);
  /** offset of each line along the scroll axis; length = lineCount + 1 */
  private lineTop = new Float64Array(1);
  private lineCount = 0;

  private sortKey: SortKey = "name";
  private sortAsc = true;

  private thumbPx = 128;
  private hud: HTMLDivElement;
  private hudTimer = 0;
  private wheelAcc = 0;
  private wheelTimer = 0;
  private visKey = "";
  private visTimer = 0;
  private editor: { input: HTMLInputElement; done: (v: string | null) => void } | null = null;
  private propSeq = 0;

  constructor(private cb: ListCallbacks) {
    this.headRow = el("div", { class: "head-row" });
    this.header = el("div", { class: "list-head" }, this.headRow);
    this.sizer = el("div", { class: "list-sizer" });
    this.overlay = el("div", { class: "list-overlay" });
    this.hud = el("div", { class: "zoom-hud", "aria-live": "polite" });
    this.viewport = el("div", { class: "list-viewport", tabindex: 0, role: "listbox", "aria-multiselectable": "true", "aria-label": "Items" }, this.sizer);
    this.el = el("div", { class: "filelist details" }, this.header, this.viewport, this.overlay, this.hud);
    this.applyCols();
    this.buildHeader();

    this.viewport.addEventListener("scroll", () => this.schedule(), { passive: true });
    new ResizeObserver(() => this.measure()).observe(this.viewport);
    this.header.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      this.cb.onHeaderMenu(ev);
    });

    // One delegated listener per event type.
    this.viewport.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 && ev.button !== 2) return;
      const t = ev.target as HTMLElement;
      if (t === this.editor?.input) return;
      this.commitEdit();
      // ignore scrollbar clicks
      if (t === this.viewport && (ev.offsetX >= this.viewport.clientWidth || ev.offsetY >= this.viewport.clientHeight)) return;
      const hdr = this.headerAt(t);
      if (hdr) {
        if (ev.button === 0) {
          if (t.closest(".chev, .c-chev")) this.cb.onToggleGroup(hdr);
          else this.cb.onGroupClick(hdr);
        }
        return;
      }
      const i = this.indexAt(t);
      if (ev.button === 0 && t.closest(".chk")) {
        ev.preventDefault();
        if (i >= 0) this.cb.onCheck(i);
        return;
      }
      const onName = i >= 0 && (this.mode !== "details" || !!t.closest(".nm, .c-icon"));
      this.cb.onPointerDown(i, ev, onName);
    });
    this.viewport.addEventListener("dblclick", (ev) => {
      const t = ev.target as HTMLElement;
      if (t.closest(".chk") || t === this.editor?.input) return;
      const hdr = this.headerAt(t);
      if (hdr) {
        this.cb.onToggleGroup(hdr);
        return;
      }
      const i = this.indexAt(t);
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
        if (!ev.ctrlKey) {
          if (this.horiz && !ev.shiftKey && ev.deltaY) {
            ev.preventDefault();
            this.viewport.scrollLeft += ev.deltaMode === 0 ? ev.deltaY : ev.deltaY * 40;
          }
          return;
        }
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
      if (ev.target instanceof HTMLInputElement) return;
      ev.preventDefault();
      if (this.headerAt(ev.target as HTMLElement)) return;
      this.cb.onContext(this.indexAt(ev.target as HTMLElement), ev);
    });
  }

  // ---------------------------------------------------------------- public API

  setRows(rows: Row[], scroll?: number): void {
    this.rows = rows;
    this.visKey = "";
    this.relayout();
    if (scroll !== undefined) this.scrollTop = scroll;
    this.invalidate();
  }

  getRows(): Row[] {
    return this.rows;
  }

  /** Everything that decides how items look. */
  setView(v: { mode: ViewMode; iconPx: number; thumbs: boolean; columns: ColId[]; checks: boolean; rowH: number }): void {
    const modeChanged = v.mode !== this.mode;
    const colsChanged = v.columns.join() !== this.columns.join();
    const changed =
      modeChanged || colsChanged || v.iconPx !== this.iconPx || v.thumbs !== this.thumbs || v.checks !== this.checks || v.rowH !== this.rowH;
    if (!changed) return;
    this.cancelEdit();
    const anchor = this.topRow();
    this.mode = v.mode;
    this.iconPx = v.iconPx;
    this.thumbs = v.thumbs;
    this.columns = v.columns;
    this.checks = v.checks;
    this.rowH = v.rowH;
    this.geom = geometry(this.mode, this.iconPx, v.rowH < 28);
    const want = this.geom.icon * (window.devicePixelRatio || 1);
    this.thumbPx = want <= 64 ? 64 : want <= 128 ? 128 : 256;
    for (const m of ["icons", "small", "list", "details", "tiles", "content"]) this.el.classList.toggle(m, m === this.mode);
    this.el.classList.toggle("checks", this.checks);
    const s = this.el.style;
    s.setProperty("--row-h", this.rowH + "px");
    s.setProperty("--tile-w", this.geom.w ? this.geom.w + "px" : "100%");
    s.setProperty("--tile-h", this.geom.h + "px");
    s.setProperty("--icon-px", this.geom.icon + "px");
    this.applyCols();
    this.buildHeader();
    this.resetPool();
    this.perLine = 0; // force a line rebuild
    this.relayout();
    if (modeChanged) {
      this.viewport.scrollTop = 0;
      this.viewport.scrollLeft = 0;
    }
    if (anchor > 0 && anchor < this.rows.length) this.scrollTop = Math.max(0, this.topOf(this.lineOf(anchor)) - this.pad());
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
    if (!n || !this.extent()) return [];
    const top = this.scrollTop;
    const a = Math.min(n - 1, this.lineAtY(top));
    const b = Math.min(n - 1, this.lineAtY(top + this.extent()));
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
    const c = this.columns.indexOf("size");
    if (c < 1) return;
    for (const s of this.pool as RowSlot[]) {
      const r = s._row;
      if (r && !isHeader(r) && r.isDir) setText(s._cells[c - 1], this.cb.folderSizeText(r));
    }
  }

  setSort(key: SortKey, asc: boolean): void {
    this.sortKey = key;
    this.sortAsc = asc;
    for (const h of this.header.querySelectorAll<HTMLElement>(".h-cell")) {
      const on = h.dataset.sort === key;
      h.classList.toggle("sorted", on);
      h.dataset.dir = on ? (asc ? "asc" : "desc") : "";
      h.classList.toggle("filtered", this.cb.colFiltered(h.dataset.col as ColId));
    }
  }

  /** Overlay message (loading / error / empty). */
  setOverlay(node: Node | null): void {
    this.overlay.replaceChildren();
    if (node) this.overlay.append(node);
    this.overlay.classList.toggle("on", !!node);
  }

  /** Scroll offset along the scroll axis. */
  get scrollTop(): number {
    return this.horiz ? this.viewport.scrollLeft : this.viewport.scrollTop;
  }
  set scrollTop(v: number) {
    if (this.horiz) this.viewport.scrollLeft = v;
    else this.viewport.scrollTop = v;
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
    for (const s of this.pool) {
      s._line = -1;
      if (this.mode !== "details") for (const t of (s as GridLine)._tiles) t._row = null;
    }
    this.render();
  }

  /** Scrolls so that row `i` is fully visible. */
  ensureVisible(i: number): void {
    if (i < 0 || i >= this.rows.length) return;
    const line = this.lineOf(i);
    const top = this.topOf(line);
    const h = this.heightOf(line);
    const st = this.scrollTop;
    const pad = this.pad();
    if (top < st) this.scrollTop = top - pad;
    else if (top + h > st + this.extent()) this.scrollTop = top + h - this.extent() + pad;
  }

  /** Keyboard movement: returns the target entry row index (never a header). */
  move(from: number, dir: "up" | "down" | "left" | "right" | "pageup" | "pagedown" | "home" | "end"): number {
    const n = this.rows.length;
    if (!n) return -1;
    if (dir === "home") return this.nextEntry(0, 1);
    if (dir === "end") return this.nextEntry(n - 1, -1);
    if (from < 0 || from >= n) return this.nextEntry(0, 1);

    if (this.mode === "details" || (this.mode === "content" && (dir === "up" || dir === "down"))) {
      if (dir === "left" || dir === "right") return from;
      const page = Math.max(1, Math.floor(this.viewH / this.rowH) - 1);
      const step = dir === "up" ? -1 : dir === "down" ? 1 : dir === "pageup" ? -page : page;
      const target = Math.max(0, Math.min(n - 1, from + step));
      return this.nextEntry(target, step < 0 ? -1 : 1, from);
    }
    if (this.horiz) {
      // lines are columns: up/down walk inside a column, left/right jump columns
      if (dir === "up") return this.nextEntry(Math.max(0, from - 1), -1, from);
      if (dir === "down") return this.nextEntry(Math.min(n - 1, from + 1), 1, from);
      const cols = dir === "left" || dir === "right" ? 1 : Math.max(1, Math.floor(this.viewW / this.geom.w) - 1);
      const d = dir === "left" || dir === "pageup" ? -1 : 1;
      return Math.max(0, Math.min(n - 1, from + d * cols * this.perLine));
    }
    if (dir === "left") return this.nextEntry(Math.max(0, from - 1), -1, from);
    if (dir === "right") return this.nextEntry(Math.min(n - 1, from + 1), 1, from);
    const line = this.lineOf(from);
    const col = from - this.lineStart[line];
    const visibleLines = Math.max(1, Math.floor(this.viewH / this.geom.h) - 1);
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

  /** The bound DOM element for a row, if rendered. */
  elementFor(i: number): HTMLElement | null {
    if (this.mode === "details") {
      for (const s of this.pool) if (s._line === i) return s;
      return null;
    }
    for (const s of this.pool) for (const t of (s as GridLine)._tiles) if (t._i === i && t._row) return t;
    return null;
  }

  // ------------------------------------------------------------- inline rename

  /**
   * Edits a name in place. Resolves with the new text (null = cancelled) and whether Tab
   * asked to continue with the next (+1) / previous (-1) item.
   */
  editName(i: number, value: string, selectStem: boolean): Promise<{ value: string | null; tab: 0 | 1 | -1 }> {
    this.cancelEdit();
    this.ensureVisible(i);
    this.render();
    const host = this.elementFor(i);
    const label = host?.querySelector<HTMLElement>(this.mode === "details" ? ".nm" : ".t-name");
    if (!host || !label) return Promise.resolve({ value: null, tab: 0 });
    const a = label.getBoundingClientRect();
    const b = this.sizer.getBoundingClientRect();
    const input = el("input", { class: "rename-input", type: "text", spellcheck: "false", autocomplete: "off", "aria-label": "Rename" });
    input.value = value;
    const centered = this.mode === "icons";
    const cell = host.querySelector<HTMLElement>(this.mode === "details" ? ".c-name" : ".t-name")!.getBoundingClientRect();
    const fit = () => {
      // grow with the text like Explorer does, within the name cell
      const probe = document.createElement("canvas").getContext("2d")!;
      probe.font = getComputedStyle(input).font;
      const w = probe.measureText(input.value).width + 18;
      const max = centered ? this.geom.w - 4 : Math.max(120, (this.mode === "details" ? cell.right : host.getBoundingClientRect().right) - a.left - 2);
      const width = Math.max(centered ? 60 : 40, Math.min(max, w));
      input.style.width = width + "px";
      input.style.left = (centered ? (cell.left + cell.right) / 2 - b.left - width / 2 : a.left - b.left - 5) + "px";
    };
    input.style.top = (centered ? cell.top - b.top - 2 : (a.top + a.bottom) / 2 - b.top - 11) + "px";
    this.sizer.append(input);
    fit();
    return new Promise((resolve) => {
      let finished = false;
      const done = (v: string | null, tab: 0 | 1 | -1 = 0) => {
        if (finished) return;
        finished = true;
        if (this.editor?.input === input) this.editor = null;
        const hadFocus = document.activeElement === input;
        input.remove();
        if (hadFocus) this.focus();
        resolve({ value: v, tab });
      };
      this.editor = { input, done };
      input.addEventListener("input", () => {
        const clean = input.value.replace(/[<>:"/\\|?*\x00-\x1f]/g, "");
        if (clean !== input.value) {
          const at = (input.selectionStart ?? 1) - (input.value.length - clean.length);
          input.value = clean;
          input.setSelectionRange(at, at);
          this.showHud('A file name can\'t contain any of these characters:  \\ / : * ? " < > |');
        }
        fit();
      });
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") done(input.value.trim() || null);
        else if (e.key === "Escape") done(null);
        else if (e.key === "Tab") done(input.value.trim() || null, e.shiftKey ? -1 : 1);
        else if (e.key === "F2") {
          const dot = input.value.lastIndexOf(".");
          const all = input.selectionStart === 0 && input.selectionEnd === input.value.length;
          input.setSelectionRange(0, all && dot > 0 ? dot : input.value.length);
        } else return;
        e.preventDefault();
      });
      for (const t of ["pointerdown", "dblclick", "contextmenu"]) input.addEventListener(t, (e) => e.stopPropagation());
      input.addEventListener("blur", () => done(input.value.trim() || null));
      input.focus({ preventScroll: true });
      const dot = value.lastIndexOf(".");
      if (selectStem && dot > 0) input.setSelectionRange(0, dot);
      else input.select();
    });
  }

  get editing(): boolean {
    return this.editor !== null;
  }
  private commitEdit(): void {
    this.editor?.done(this.editor.input.value.trim() || null);
  }
  cancelEdit(): void {
    this.editor?.done(null);
  }

  // ----------------------------------------------------------- rubber band

  /** Starts rubber-band selection from a pointerdown. `onClick` runs if the pointer never moved. */
  marquee(down: PointerEvent, onClick: () => void): void {
    const vp = this.viewport;
    const r0 = vp.getBoundingClientRect();
    const sx = down.clientX - r0.left + vp.scrollLeft;
    const sy = down.clientY - r0.top + vp.scrollTop;
    let last = down;
    let box: HTMLDivElement | null = null;
    let timer = 0;
    const update = () => {
      const r = vp.getBoundingClientRect();
      const x = Math.max(0, Math.min(vp.scrollWidth, last.clientX - r.left + vp.scrollLeft));
      const y = Math.max(0, Math.min(vp.scrollHeight, last.clientY - r.top + vp.scrollTop));
      const left = Math.min(sx, x), right = Math.max(sx, x), top = Math.min(sy, y), bottom = Math.max(sy, y);
      if (!box) return;
      Object.assign(box.style, { left: left + "px", top: top + "px", width: right - left + "px", height: bottom - top + "px" });
      this.cb.onMarquee(this.rowsIn(left, top, right, bottom), "move", last);
    };
    const move = (e: PointerEvent) => {
      last = e;
      if (!box) {
        if (Math.abs(e.clientX - down.clientX) < 4 && Math.abs(e.clientY - down.clientY) < 4) return;
        box = el("div", { class: "marquee" });
        this.sizer.append(box);
        vp.setPointerCapture(down.pointerId);
        this.cb.onMarquee([], "start", e);
        timer = window.setInterval(() => {
          const r = vp.getBoundingClientRect();
          const dy = last.clientY < r.top ? last.clientY - r.top : last.clientY > r.bottom ? last.clientY - r.bottom : 0;
          const dx = last.clientX < r.left ? last.clientX - r.left : last.clientX > r.right ? last.clientX - r.right : 0;
          if (!dx && !dy) return;
          vp.scrollTop += dy / 3;
          vp.scrollLeft += dx / 3;
          update();
        }, 16);
      }
      update();
    };
    const end = (e: PointerEvent) => {
      clearInterval(timer);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      if (box) {
        box.remove();
        this.cb.onMarquee([], "end", e);
      } else onClick();
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
  }

  /** Entry rows intersecting a rectangle in content coordinates. */
  private rowsIn(left: number, top: number, right: number, bottom: number): number[] {
    const out: number[] = [];
    if (!this.lineCount) return out;
    const [a0, a1] = this.horiz ? [left, right] : [top, bottom];
    const from = Math.max(0, Math.min(this.lineCount - 1, this.lineAtY(a0)));
    const to = Math.max(0, Math.min(this.lineCount - 1, this.lineAtY(a1)));
    for (let l = from; l <= to; l++) {
      if (this.topOf(l) > a1 || this.topOf(l) + this.heightOf(l) < a0) continue;
      if (this.mode === "details") {
        if (!isHeader(this.rows[l]) && left <= this.rowWidth()) out.push(l);
        continue;
      }
      if (this.isHeaderLine(l)) continue;
      for (let i = this.lineStart[l]; i < this.lineStart[l + 1]; i++) {
        const k = i - this.lineStart[l];
        const size = this.horiz ? this.geom.h : this.geom.w || this.viewW;
        const p = GRID_PAD + k * size;
        const [b0, b1] = this.horiz ? [top, bottom] : [left, right];
        if (p + 4 <= b1 && p + size - 4 >= b0) out.push(i);
      }
    }
    return out;
  }

  // -------------------------------------------------------------- internals

  private pad(): number {
    return this.mode === "details" ? ROW_PAD : GRID_PAD;
  }
  /** Viewport length along the scroll axis. */
  private extent(): number {
    return this.horiz ? this.viewW : this.viewH;
  }

  private topRow(): number {
    if (!this.lineCount) return -1;
    const l = Math.min(this.lineCount - 1, this.lineAtY(this.scrollTop + this.pad()));
    return this.mode === "details" ? l : this.lineStart[l];
  }

  private schedule(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.headRow.style.transform = `translateX(${-this.viewport.scrollLeft}px)`;
      this.render();
    });
  }

  private measure(): void {
    const w = this.viewport.clientWidth;
    const h = this.viewport.clientHeight;
    const changed = w !== this.viewW || h !== this.viewH;
    this.viewW = w;
    this.viewH = h;
    if (changed && this.mode !== "details") this.relayout();
    this.invalidateLight();
  }

  private invalidateLight(): void {
    for (const s of this.pool) s._line = -1;
    this.render();
  }

  private relayout(): void {
    this.horiz = this.mode === "list" && !this.rows.some(isHeader);
    this.el.classList.toggle("horiz", this.horiz);
    if (this.mode === "details") {
      this.lineCount = this.rows.length;
      this.sizer.style.height = Math.round(this.lineCount * this.rowH) + ROW_PAD * 2 + "px";
      this.sizer.style.width = this.rowWidth() + "px";
      return;
    }
    const w = this.viewport.clientWidth;
    const h = this.viewport.clientHeight;
    if (w && h) {
      const fit = this.horiz
        ? Math.max(1, Math.floor((h - GRID_PAD * 2) / this.geom.h))
        : this.geom.w
          ? Math.max(1, Math.floor((w - GRID_PAD * 2) / this.geom.w))
          : 1;
      if (fit !== this.perLine) {
        this.perLine = fit;
        this.resetPool();
      }
    }
    // break rows into lines (headers on their own line, tiles wrap per group)
    const per = Math.max(1, this.perLine);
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
      top += this.horiz ? this.geom.w : isHeader(rows[starts[l]]) ? GRID_HDR_H : this.geom.h;
    }
    this.lineStart[count] = rows.length;
    this.lineTop[count] = top;
    this.lineCount = count;
    this.sizer.style.height = this.horiz ? "100%" : Math.round(top + GRID_PAD) + "px";
    this.sizer.style.width = this.horiz ? Math.round(top + GRID_PAD) + "px" : "100%";
  }

  private isHeaderLine(l: number): boolean {
    return isHeader(this.rows[this.lineStart[l]]);
  }

  private topOf(line: number): number {
    return this.mode === "details" ? ROW_PAD + line * this.rowH : this.lineTop[line];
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
    if (this.mode === "details") return Math.max(0, Math.floor((y - ROW_PAD) / this.rowH));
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
    if (!this.viewH || !this.viewW) {
      // ResizeObserver hasn't reported yet (first frame / hidden window): measure directly
      this.viewH = this.viewport.clientHeight;
      this.viewW = this.viewport.clientWidth;
      if (!this.viewH || !this.viewW) return;
    }
    if (this.mode !== "details" && !this.perLine) this.relayout();
    const top = this.scrollTop;
    const avg = this.mode === "details" ? this.rowH : this.horiz ? this.geom.w : Math.min(this.geom.h, GRID_HDR_H);
    const over = this.horiz ? 1 : OVERSCAN;
    const need = Math.ceil(this.extent() / avg) + over * 2 + 1;
    if (this.pool.length < need) {
      this.ensurePool(need);
      for (const s of this.pool) s._line = -1;
    }
    const size = this.pool.length;
    const first = Math.max(0, this.lineAtY(top) - over);
    let last = Math.min(count - 1, this.lineAtY(top + this.extent()) + over);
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
          if (this.mode !== "details") this.clearTiles(s as GridLine);
        }
      }
    }
    this.noteVisible(top);
  }

  /** Fires onVisibleChange (debounced) when the on-screen range moves. */
  private noteVisible(top: number): void {
    const a = this.lineAtY(top);
    const b = this.lineAtY(top + this.extent());
    const key = `${this.mode}:${this.lineCount}:${a}:${b}:${this.rows.length}:${this.columns.join()}`;
    if (key === this.visKey) return;
    this.visKey = key;
    clearTimeout(this.visTimer);
    this.visTimer = window.setTimeout(() => {
      this.cb.onVisibleChange();
      void this.loadProps();
    }, VISIBLE_DEBOUNCE);
  }

  /** Fetches property columns for the rows on screen. */
  private async loadProps(): Promise<void> {
    if (this.mode !== "details") return;
    const cols = this.columns.filter((c) => COLS[c].prop);
    if (!cols.length) return;
    const missing = this.visibleEntries().filter((e) => !e.isDir && cols.some((c) => !propCache.get(pathKey(e.path))?.has(c)));
    if (!missing.length) return;
    const seq = ++this.propSeq;
    try {
      const vals = await api.itemProps(missing.map((e) => e.path), cols.map((c) => COLS[c].prop!));
      if (propCache.size > 5000) propCache.clear();
      missing.forEach((e, i) => {
        const k = pathKey(e.path);
        const m = propCache.get(k) ?? new Map<ColId, string>();
        cols.forEach((c, j) => m.set(c, vals[i]?.[j] ?? ""));
        propCache.set(k, m);
      });
      if (seq === this.propSeq) this.invalidateLight();
    } catch {
      /* the cells stay empty */
    }
  }

  private bind(s: Slot, line: number): void {
    s._line = line;
    s.style.display = "";
    s.style.transform = this.horiz ? `translateX(${this.topOf(line)}px)` : `translateY(${this.topOf(line)}px)`;
    if (this.mode === "details") this.bindRow(s as RowSlot, this.rows[line]);
    else this.bindLine(s as GridLine, line);
  }

  // ---- details rows

  private makeRow(): Slot {
    const icon = el("span", { class: "c-icon" });
    const name = el("span", { class: "nm" });
    const chk = el("span", { class: "chk", "aria-hidden": "true" });
    const first = el("span", { class: "c-name" }, chk, icon, name);
    const cells = this.columns.slice(1).map((c) => el("span", { class: "cell" + (COLS[c].right ? " right" : "") }));
    const s = el("div", { class: "row", role: "option" }, first, ...cells) as unknown as RowSlot;
    s._cells = cells;
    s._icon = icon;
    s._name = name;
    return s;
  }

  private bindRow(s: RowSlot, r: Row): void {
    s._row = r;
    if (isHeader(r)) {
      s.className = "row hdr" + (r.collapsed ? " collapsed" : "");
      delete s._icon.dataset.ico;
      s._icon.className = "c-icon c-chev";
      s._icon.replaceChildren(fl(r.collapsed ? "" : ""));
      setText(s._name, `${r.label} (${r.count.toLocaleString()})`);
      s._name.title = "";
      for (const c of s._cells) setText(c, "");
      return;
    }
    s.className = "row" + (r.isDir ? " dir" : "") + (r.hidden ? " hidden-entry" : "");
    s._icon.className = "c-icon";
    setEntryIcon(s._icon, r, 16);
    setText(s._name, displayName(r));
    s._name.title = r.name;
    for (let i = 0; i < s._cells.length; i++) {
      const t = this.cellText(this.columns[i + 1], r);
      setText(s._cells[i], t);
      s._cells[i].title = t.length > 18 ? t : "";
    }
    this.applyState(s, r);
  }

  private cellText(c: ColId, e: Entry): string {
    switch (c) {
      case "modified": return formatDate(e.modified);
      case "created": return formatDate(e.created);
      case "accessed": return formatDate(e.accessed);
      case "deleted": return formatDate(e.deleted ?? 0);
      case "type": return typeName(e);
      case "size": return e.isDir ? this.cb.folderSizeText(e) : formatKB(e.size);
      case "ext": return e.ext ? "." + e.ext : "";
      case "kind": return KIND_LABEL[kindOf(e.ext, e.isDir)].replace(/s$/, "");
      case "folder": return dirname(e.path);
      case "original": return dirname(e.original ?? "");
      case "attributes": return attrText(e.attrs);
      case "name": return e.name;
      default: return propCache.get(pathKey(e.path))?.get(c) ?? "";
    }
  }

  private applyState(node: HTMLElement, e: Entry): void {
    const cl = node.classList;
    const sel = this.cb.isSelected(e);
    cl.toggle("sel", sel);
    cl.toggle("focus", this.cb.isFocused(e));
    cl.toggle("cut", this.cb.isCut(e));
    cl.toggle("drop", this.cb.isDropTarget(e));
    node.setAttribute("aria-selected", sel ? "true" : "false");
  }

  // ---- tiles

  private makeLine(): GridLine {
    const hdr = el("div", { class: "gline-hdr" });
    const s = el("div", { class: "gline" }, hdr) as unknown as GridLine;
    s._hdr = hdr;
    s._tiles = [];
    for (let i = 0; i < Math.max(1, this.perLine); i++) {
      const glyph = el("span", { class: "t-glyph" });
      const pic = el("span", { class: "t-pic" }, glyph);
      const name = el("span", { class: "t-name" });
      const sub = el("span", { class: "t-sub" });
      const sub2 = el("span", { class: "t-sub t-sub2" });
      const chk = el("span", { class: "chk", "aria-hidden": "true" });
      const t = el("div", { class: "tile", role: "option" }, chk, pic, el("span", { class: "t-text" }, name, sub), sub2) as unknown as Tile;
      Object.assign(t, {
        _i: -1, _row: null, _pic: pic, _glyph: glyph, _img: null, _src: "", _key: "",
        _loaded: false, _retried: false, _retryTimer: 0, _name: name, _sub: sub, _sub2: sub2,
      });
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
    if (this.horiz) s.style.height = "";
    else s.style.height = this.heightOf(line) + "px";
    if (isHeader(first)) {
      s._row = first;
      s.className = "gline is-hdr" + (first.collapsed ? " collapsed" : "");
      s._hdr.replaceChildren(
        el("span", { class: "chev" }, fl(first.collapsed ? "" : "")),
        el("span", { class: "g-label" }, `${first.label} (${first.count.toLocaleString()})`),
        el("span", { class: "g-rule" }),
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

  /** Cancels any thumbnail load (frees decoded memory) and shows the icon. */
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
    setText(t._name, displayName(e));
    if (this.mode === "tiles") setText(t._sub, e.isDir ? typeName(e) : `${typeName(e)}\n${formatSize(e.size)}`);
    else if (this.mode === "content") {
      setText(t._sub, `Type: ${typeName(e)}`);
      setText(t._sub2, `Date modified: ${formatDate(e.modified)}${e.isDir ? "" : `\nSize: ${formatSize(e.size)}`}`);
    }
    t.title = e.isDir
      ? `${e.name}\nDate created: ${formatDate(e.created)}`
      : `${e.name}\nItem type: ${typeName(e)}\nDate modified: ${formatDate(e.modified)}\nSize: ${formatSize(e.size)}`;
    setEntryIcon(t._glyph, e, this.geom.icon);
    const key = pathKey(e.path) + "|" + e.modified; // an edited file gets another chance
    const wants = this.thumbs && this.geom.icon >= THUMB_MIN && !thumbFailed.has(key);
    const src = wants ? api.thumbUrl(e.path, this.thumbPx, e.modified) : "";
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
    this.headRow.replaceChildren();
    if (this.mode !== "details") return;
    this.headRow.style.transform = `translateX(${-this.viewport.scrollLeft}px)`;
    for (const id of this.columns) {
      const c = COLS[id];
      const h = el("div", { class: "h-cell" + (id === "name" ? " h-name" : ""), "data-col": id, title: c.label });
      if (id === "name") {
        const all = el("span", { class: "chk", title: "Select all" });
        all.addEventListener("click", (e) => {
          e.stopPropagation();
          this.cb.onCheckAll();
        });
        h.append(all);
      }
      h.append(el("span", { class: "h-arrow" }, fl("")), el("span", { class: "h-label" }, c.label));
      if (c.sort) {
        const key = c.sort;
        h.dataset.sort = key;
        h.addEventListener("click", () => {
          if (!h.dataset.dragged) this.cb.onSort(key);
          delete h.dataset.dragged;
        });
      }
      if (c.filter) {
        const f = el("button", { class: "h-filter", title: `Filter by ${c.label}`, "aria-label": `Filter by ${c.label}` }, fl(""));
        f.addEventListener("click", (e) => {
          e.stopPropagation();
          this.cb.onColFilter(id, f);
        });
        f.addEventListener("pointerdown", (e) => e.stopPropagation());
        h.append(f);
      }
      const grip = el("span", { class: "h-grip" });
      grip.addEventListener("click", (e) => e.stopPropagation());
      grip.addEventListener("pointerdown", (e) => this.startColResize(e, id));
      grip.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        this.fitColumn(id);
      });
      h.append(grip);
      if (id !== "name") h.addEventListener("pointerdown", (e) => this.startColDrag(e, id, h));
      this.headRow.append(h);
    }
    this.setSort(this.sortKey, this.sortAsc);
  }

  /** Drag a header to reorder columns (the name column stays first). */
  private startColDrag(e: PointerEvent, id: ColId, h: HTMLElement): void {
    if (e.button !== 0) return;
    const x0 = e.clientX;
    let to = -1;
    const move = (ev: PointerEvent) => {
      if (!h.dataset.dragged && Math.abs(ev.clientX - x0) < 6) return;
      h.dataset.dragged = "1";
      h.style.transform = `translateX(${ev.clientX - x0}px)`;
      h.classList.add("moving");
      const cells = [...this.headRow.children] as HTMLElement[];
      to = cells.findIndex((c) => {
        if (c === h) return false;
        const r = c.getBoundingClientRect();
        return ev.clientX >= r.left && ev.clientX < r.right;
      });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      h.style.transform = "";
      h.classList.remove("moving");
      if (to > 0) {
        const next = this.columns.filter((c) => c !== id);
        next.splice(to, 0, id);
        this.cb.onColumns(next);
      }
      setTimeout(() => delete h.dataset.dragged);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  private startColResize(e: PointerEvent, col: ColId): void {
    e.preventDefault();
    e.stopPropagation();
    const grip = e.target as HTMLElement;
    grip.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = this.width(col);
    const onMove = (ev: PointerEvent) => {
      this.widths[col] = Math.max(40, Math.min(1200, startW + ev.clientX - startX));
      this.applyCols();
    };
    const onUp = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      save("colw", this.widths);
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
  }

  /** "Size column to fit". */
  fitColumn(col: ColId): void {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = getComputedStyle(this.viewport).font;
    let w = ctx.measureText(COLS[col].label).width + 30;
    const step = Math.max(1, Math.floor(this.rows.length / 2000));
    for (let i = 0; i < this.rows.length; i += step) {
      const r = this.rows[i];
      if (isHeader(r)) continue;
      const t = col === "name" ? displayName(r) : this.cellText(col, r);
      w = Math.max(w, ctx.measureText(t).width + (col === "name" ? (this.checks ? 62 : 38) : 18));
    }
    this.widths[col] = Math.min(900, Math.ceil(w));
    this.applyCols();
    save("colw", this.widths);
  }

  fitAll(): void {
    for (const c of this.columns) this.fitColumn(c);
  }

  private width(c: ColId): number {
    return this.widths[c] ?? COLS[c].width;
  }
  private rowWidth(): number {
    return 16 + this.columns.reduce((n, c) => n + this.width(c), 0);
  }

  private applyCols(): void {
    this.el.style.setProperty("--cols", this.columns.map((c) => this.width(c) + "px").join(" "));
    this.el.style.setProperty("--row-w", this.columns.reduce((n, c) => n + this.width(c), 0) + "px");
    if (this.mode === "details") this.sizer.style.width = this.rowWidth() + "px";
  }
}

function setText(n: HTMLElement, s: string): void {
  if (n.textContent !== s) n.textContent = s;
}
