// Home (Quick access + Recent) and This PC (folders + drives). Small lists, so plain DOM.

import { api, type DriveInfo, type Entry, type HomeItem, type Place } from "../api";
import { el, errMsg, fl, formatDate, formatSize } from "../ui/common";
import { entryIcon, shellIcon } from "../ui/icons";
import { dirname, titleFor } from "./paths";
import { displayName } from "./types";

export interface PageCallbacks {
  open(e: Entry): void;
  openInNewTab(path: string): void;
  context(e: Entry, pinned: boolean, ev: MouseEvent): void;
  selected(e: Entry | null): void;
  focusable(): void;
}

/** A drive or folder as an Entry. */
export function placeEntry(path: string, name = titleFor(path)): Entry {
  return { name, path, isDir: true, size: 0, modified: 0, ext: "", hidden: false, created: 0, accessed: 0, attrs: /^[a-z]:\\?$/i.test(path) ? 4 : 0 };
}

export class Pages {
  readonly el = el("div", { class: "page", tabindex: 0 });
  private sel: HTMLElement | null = null;
  private seq = 0;
  private collapsed = new Set<string>();
  /** Windows' Quick access data from the last Home load. */
  home: HomeItem[] = [];

  constructor(private cb: PageCallbacks) {
    this.el.addEventListener("pointerdown", (e) => {
      if (!(e.target as HTMLElement).closest(".pg-item, .pg-head")) this.select(null);
    });
    this.el.addEventListener("contextmenu", (e) => e.preventDefault());
    this.el.addEventListener("keydown", (e) => this.onKey(e));
  }

  get selected(): Entry | null {
    return (this.sel as unknown as { _e?: Entry } | null)?._e ?? null;
  }

  /** Entries shown right now (status bar). */
  get count(): number {
    return this.el.querySelectorAll(".pg-item").length;
  }

  async show(path: string, places: Place[], opts: { recentFiles: boolean; pinned: string[] }): Promise<void> {
    const seq = ++this.seq;
    this.sel = null;
    const known = places.filter((p) => p.kind !== "drive" && p.kind !== "home");
    if (path === "thispc:") {
      const draw = (drives: Map<string, DriveInfo>) =>
        this.el.replaceChildren(
          this.section("Folders", known.map((p) => this.tile(placeEntry(p.path, p.name)))),
          this.section("Devices and drives", places.filter((p) => p.kind === "drive").map((p) => this.drive(p, drives.get(p.path)))),
        );
      if (!this.el.childElementCount || this.el.dataset.page !== path) draw(new Map());
      this.el.dataset.page = path;
      const d = await api.drives().catch((): DriveInfo[] => []);
      if (seq === this.seq) draw(new Map(d.map((x) => [x.path, x])));
      return;
    }
    this.el.dataset.page = path;
    let items: HomeItem[] = [];
    let failed = "";
    try {
      items = await api.homeItems();
    } catch (e) {
      failed = errMsg(e);
    }
    if (seq !== this.seq) return;
    this.home = items;
    const folders = items.filter((i) => i.entry.isDir);
    const have = new Set(folders.map((f) => f.entry.path.toLowerCase()));
    const own = opts.pinned.filter((p) => !have.has(p.toLowerCase()));
    const tiles = folders.length || own.length
      ? [...folders.map((f) => this.tile(f.entry, f.pinned)), ...own.map((p) => this.tile(placeEntry(p), true))]
      : known.map((p) => this.tile(placeEntry(p.path, p.name)));
    const files = opts.recentFiles ? items.filter((i) => !i.entry.isDir).map((i) => i.entry) : [];
    this.el.replaceChildren(
      this.section("Quick access", tiles),
      opts.recentFiles ? this.section("Recent", files.length ? files.map((f) => this.fileRow(f)) : [el("div", { class: "pg-empty" }, failed || "After you've opened some files, we'll show the most recent ones here.")], "pg-list") : el("span"),
    );
  }

  focus(): void {
    this.el.focus({ preventScroll: true });
  }

  clear(): void {
    this.seq++;
    this.sel = null;
    this.el.replaceChildren();
  }

  private section(title: string, items: HTMLElement[], cls = "pg-grid"): HTMLElement {
    const open = !this.collapsed.has(title);
    const body = el("div", { class: cls }, ...items);
    body.style.display = open ? "" : "none";
    const chev = fl(open ? "" : "", "pg-chev");
    const head = el("button", { class: "pg-head", "aria-expanded": String(open) }, chev, el("span", {}, title));
    head.addEventListener("click", () => {
      const now = body.style.display === "none";
      body.style.display = now ? "" : "none";
      chev.textContent = now ? "" : "";
      head.setAttribute("aria-expanded", String(now));
      if (now) this.collapsed.delete(title);
      else this.collapsed.add(title);
    });
    return el("section", { class: "pg-section" }, head, body);
  }

  private wire(node: HTMLElement, e: Entry, pinned = false): HTMLElement {
    (node as unknown as { _e: Entry })._e = e;
    if (e.isDir) node.dataset.path = e.path; // drop target
    node.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 1) this.select(node);
    });
    node.addEventListener("dblclick", () => this.cb.open(e));
    node.addEventListener("mousedown", (ev) => {
      if (ev.button === 1) ev.preventDefault();
    });
    node.addEventListener("auxclick", (ev) => {
      if (ev.button === 1 && e.isDir) this.cb.openInNewTab(e.path);
    });
    node.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      this.select(node);
      this.cb.context(e, pinned, ev);
    });
    return node;
  }

  private tile(e: Entry, pinned = false): HTMLElement {
    const loc = dirname(e.path);
    return this.wire(
      el("div", { class: "pg-item pg-tile", title: e.path },
        el("span", { class: "pg-icon" }, shellIcon(e.path, 48, "i-folder")),
        el("span", { class: "pg-text" },
          el("span", { class: "pg-name" }, e.name),
          el("span", { class: "pg-sub" }, titleFor(loc) || "Stored locally"),
          pinned ? fl("", "pg-pin") : null)),
      e, pinned);
  }

  private drive(p: Place, d: DriveInfo | undefined): HTMLElement {
    const used = d && d.total ? (d.total - d.free) / d.total : 0;
    const bar = el("span", { class: "pg-bar" + (used > 0.9 ? " full" : "") }, el("span", { style: `width:${(used * 100).toFixed(1)}%` }));
    return this.wire(
      el("div", { class: "pg-item pg-drive", title: d ? `${d.kind}${d.fs ? ` · ${d.fs}` : ""}` : p.name },
        el("span", { class: "pg-icon" }, shellIcon(p.path, 48, "p-drive")),
        el("span", { class: "pg-text" },
          el("span", { class: "pg-name" }, p.name),
          d && d.total ? bar : null,
          d && d.total ? el("span", { class: "pg-sub" }, `${formatSize(d.free)} free of ${formatSize(d.total)}`) : null)),
      placeEntry(p.path, p.name));
  }

  private fileRow(e: Entry): HTMLElement {
    return this.wire(
      el("div", { class: "pg-item pg-row", title: e.path },
        el("span", { class: "pg-icon" }, entryIcon(e, 16)),
        el("span", { class: "pg-name" }, displayName(e)),
        el("span", { class: "pg-sub" }, formatDate(e.modified)),
        el("span", { class: "pg-sub" }, dirname(e.path))),
      e);
  }

  private select(node: HTMLElement | null): void {
    this.sel?.classList.remove("sel");
    this.sel = node;
    node?.classList.add("sel");
    node?.scrollIntoView({ block: "nearest" });
    this.cb.selected(this.selected);
  }

  private onKey(e: KeyboardEvent): void {
    const items = [...this.el.querySelectorAll<HTMLElement>(".pg-item")].filter((i) => i.offsetParent);
    const i = this.sel ? items.indexOf(this.sel) : -1;
    const dir = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (dir && !e.altKey && items.length) {
      // up/down jump by what is visually above/below
      let to = i < 0 ? 0 : i + dir;
      if (i >= 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        const r = items[i].getBoundingClientRect();
        const cand = items.filter((c) => (dir > 0 ? c.getBoundingClientRect().top >= r.bottom - 2 : c.getBoundingClientRect().bottom <= r.top + 2));
        const row = dir > 0 ? cand[0] : cand[cand.length - 1];
        if (!row) return;
        const y = row.getBoundingClientRect().top;
        const best = cand.filter((c) => Math.abs(c.getBoundingClientRect().top - y) < 4)
          .sort((a, b) => Math.abs(a.getBoundingClientRect().left - r.left) - Math.abs(b.getBoundingClientRect().left - r.left))[0];
        to = items.indexOf(best);
      }
      if (items[to]) this.select(items[to]);
      e.preventDefault();
    } else if (e.key === "Enter" && !e.altKey && this.selected && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      this.cb.open(this.selected);
    }
  }
}
