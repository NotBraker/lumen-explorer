// Navigation pane: Home, Gallery, Quick access pins, recent folders, then the This PC tree,
// Network and Recycle Bin, laid out like File Explorer. Folders load their children on demand.

import { api, type Entry, type Place } from "../api";
import { el, fl } from "../ui/common";
import { placeIcon } from "./tabs";
import { isInside, isPage, isServer, pathKey, titleFor } from "./paths";
import { compareNames } from "./sort";

export interface SidebarCallbacks {
  open(path: string): void;
  openInNewTab(path: string): void;
  /** `pin`: "win" = pinned to Windows Quick access, "app" = pinned in this app only, "" = not pinned. */
  context(path: string, pin: "win" | "app" | "", ev: MouseEvent): void;
  /** The Recent section was expanded / collapsed. */
  recentToggled(open: boolean): void;
  showHidden(): boolean;
}

export interface QuickItem {
  path: string;
  name: string;
  pin: "win" | "app" | "";
}

const RECENT_SHOWN = 6;

export class Sidebar {
  readonly el: HTMLDivElement;
  private top = el("div", { class: "nav-group" });
  private quick = el("div", { class: "nav-group" });
  private recentBox = el("div", { class: "nav-group nav-recent" });
  private tree = el("div", { class: "nav-group", role: "tree" });
  private recentSig = "";
  private current = "";
  private places: Place[] = [];
  private recentOpen = false;

  constructor(private cb: SidebarCallbacks) {
    this.el = el("nav", { class: "sidebar", "aria-label": "Navigation pane" }, this.top, this.quick, this.recentBox, this.tree) as HTMLDivElement;
    this.top.append(this.node("home:", 0, false), this.node("gallery:", 0, false));

    const itemOf = (t: EventTarget | null) => (t as HTMLElement).closest<HTMLElement>(".nav-item");
    this.el.addEventListener("click", (e) => {
      const it = itemOf(e.target);
      if (!it) return;
      if ((e.target as HTMLElement).closest(".nav-chev")) {
        void this.toggle(it.parentElement as HTMLElement);
        return;
      }
      if (it.dataset.path) this.cb.open(it.dataset.path);
    });
    this.el.addEventListener("dblclick", (e) => {
      const it = itemOf(e.target);
      if (it && !(e.target as HTMLElement).closest(".nav-chev")) void this.toggle(it.parentElement as HTMLElement);
    });
    this.el.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    this.el.addEventListener("auxclick", (e) => {
      const it = itemOf(e.target);
      if (e.button === 1 && it?.dataset.path) this.cb.openInNewTab(it.dataset.path);
    });
    this.el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const it = itemOf(e.target);
      if (it?.dataset.path) this.cb.context(it.dataset.path, (it.dataset.pin ?? "") as "win" | "app" | "", e);
    });
    this.el.addEventListener("keydown", (e) => this.onKey(e));
  }

  setPlaces(places: Place[]): void {
    this.places = places;
    const open = new Set([...this.tree.querySelectorAll<HTMLElement>(".nav-node.open > .nav-item")].map((i) => pathKey(i.dataset.path ?? "")));
    const pc = this.node("thispc:", 0, true);
    this.tree.replaceChildren(pc, this.node("network:", 0, true), this.node("recycle:", 0, false));
    if (!open.size || open.has("thispc:")) void this.toggle(pc, true);
    this.highlight();
  }

  setQuick(items: QuickItem[]): void {
    this.quick.replaceChildren(
      ...items.map((q) => {
        const n = this.node(q.path, 0, false, q.name);
        const it = n.firstElementChild as HTMLElement;
        it.dataset.pin = q.pin;
        if (q.pin) it.append(fl("", "nav-pin"));
        return n;
      }),
    );
    this.highlight();
  }

  setRecent(paths: string[], open: boolean): void {
    const shown = paths.filter((p) => !isPage(p)).slice(0, RECENT_SHOWN);
    const sig = shown.join("|") + open;
    if (sig === this.recentSig) return;
    this.recentSig = sig;
    this.recentOpen = open;
    this.recentBox.replaceChildren();
    if (!shown.length) return;
    const title = el(
      "button",
      { class: "nav-item nav-title", title: "Recent folders", "aria-expanded": String(open) },
      el("span", { class: "nav-chev" }, fl(open ? "" : "")),
      el("span", { class: "nav-icon" }, fl("")),
      el("span", { class: "nav-label" }, "Recent folders"),
    );
    title.addEventListener("click", (e) => {
      e.stopPropagation();
      this.cb.recentToggled(!this.recentOpen);
      this.setRecent(paths, !this.recentOpen);
    });
    this.recentBox.append(title);
    if (open) this.recentBox.append(...shown.map((p) => this.node(p, 1, false)));
    this.highlight();
  }

  setCurrent(path: string, expand: boolean): void {
    this.current = pathKey(path);
    if (expand) void this.expandTo(path);
    this.highlight();
  }

  /** A folder's contents changed: reload its children if they are shown. */
  refresh(path: string): void {
    const k = pathKey(path);
    for (const n of this.tree.querySelectorAll<HTMLElement>(".nav-node.open")) {
      const it = n.firstElementChild as HTMLElement;
      if (pathKey(it.dataset.path ?? "") === k) void this.loadChildren(n);
    }
  }

  /** Opens a collapsed folder while something is dragged over it. */
  hoverExpand(t: Element): void {
    const n = t.closest<HTMLElement>(".nav-node");
    if (n && !n.classList.contains("open") && n.querySelector(":scope > .nav-item > .nav-chev:not(.none)")) void this.toggle(n, true);
  }

  private node(path: string, depth: number, expandable: boolean, label = titleFor(path)): HTMLElement {
    const it = el(
      "div",
      { class: "nav-item", "data-path": path, title: isPage(path) ? label : path, role: "treeitem", tabindex: -1, style: `--depth:${depth}` },
      el("span", { class: "nav-chev" + (expandable ? "" : " none") }, expandable ? fl("") : null),
      el("span", { class: "nav-icon" }, placeIcon(path)),
      el("span", { class: "nav-label" }, label),
    );
    const n = el("div", { class: "nav-node" }, it, el("div", { class: "nav-kids" }));
    n.dataset.depth = String(depth);
    return n;
  }

  private async toggle(n: HTMLElement, open = !n.classList.contains("open")): Promise<void> {
    const chev = n.querySelector<HTMLElement>(":scope > .nav-item > .nav-chev");
    if (!chev || chev.classList.contains("none")) return;
    n.classList.toggle("open", open);
    chev.replaceChildren(fl(open ? "" : ""));
    n.firstElementChild!.setAttribute("aria-expanded", String(open));
    const kids = n.lastElementChild!;
    if (!open) kids.replaceChildren();
    else if (!kids.childElementCount) await this.loadChildren(n);
  }

  private async loadChildren(n: HTMLElement): Promise<void> {
    const path = (n.firstElementChild as HTMLElement).dataset.path!;
    const depth = Number(n.dataset.depth) + 1;
    const kids = n.lastElementChild as HTMLElement;
    let nodes: HTMLElement[] = [];
    if (path === "thispc:") {
      nodes = this.places.filter((p) => p.kind === "drive").map((p) => this.node(p.path, depth, true, p.name));
    } else {
      let list: Entry[] = [];
      try {
        list = path === "network:" ? await api.shellList("shell:NetworkPlacesFolder") : isServer(path) ? await api.shellList(path) : (await api.listDir(path, this.cb.showHidden())).entries;
      } catch {
        /* not readable: shown as empty */
      }
      if (!n.classList.contains("open")) return;
      const dirs = list.filter((e) => e.isDir).sort((a, b) => compareNames(a.name, b.name));
      const opened = new Map([...kids.querySelectorAll<HTMLElement>(":scope > .nav-node.open")].map((k) => [pathKey((k.firstElementChild as HTMLElement).dataset.path!), k]));
      nodes = dirs.slice(0, 2000).map((e) => opened.get(pathKey(e.path)) ?? this.node(e.path, depth, true, e.name));
      if (!dirs.length) n.querySelector<HTMLElement>(":scope > .nav-item > .nav-chev")!.classList.add("none");
    }
    kids.replaceChildren(...nodes);
    this.highlight();
  }

  /** "Expand to open folder". */
  private async expandTo(path: string): Promise<void> {
    if (isPage(path) || path.startsWith("\\\\")) return;
    let box: Element | null = this.tree;
    let n = box.querySelector<HTMLElement>(":scope > .nav-node");
    for (let guard = 0; n && guard < 64; guard++) {
      await this.toggle(n, true);
      box = n.lastElementChild;
      n = null;
      for (const c of Array.from(box?.children ?? [])) {
        const p = (c.firstElementChild as HTMLElement).dataset.path!;
        if (isInside(path, p)) n = c as HTMLElement;
      }
      if (n && pathKey((n.firstElementChild as HTMLElement).dataset.path!) === pathKey(path)) break;
    }
    this.highlight();
    if (pathKey(path) === this.current) this.tree.querySelector(".nav-item.current")?.scrollIntoView({ block: "nearest" });
  }

  private onKey(e: KeyboardEvent): void {
    const items = [...this.el.querySelectorAll<HTMLElement>(".nav-item")].filter((i) => i.offsetParent);
    const i = items.indexOf(document.activeElement as HTMLElement);
    const cur = items[i];
    if (!cur) return;
    const n = cur.parentElement as HTMLElement;
    if (e.key === "ArrowDown") items[Math.min(items.length - 1, i + 1)].focus();
    else if (e.key === "ArrowUp") items[Math.max(0, i - 1)].focus();
    else if (e.key === "ArrowRight") void this.toggle(n, true);
    else if (e.key === "ArrowLeft") {
      if (n.classList.contains("open")) void this.toggle(n, false);
      else (n.parentElement?.closest(".nav-node")?.firstElementChild as HTMLElement | null)?.focus();
    } else if (e.key === "Enter" || e.key === " ") cur.click();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  focus(): void {
    (this.el.querySelector<HTMLElement>(".nav-item.current") ?? this.el.querySelector<HTMLElement>(".nav-item"))?.focus();
  }

  private highlight(): void {
    // one highlight only: the first place that shows this folder, else its closest parent in the tree
    const items = [...this.el.querySelectorAll<HTMLElement>(".nav-item")].filter((i) => i.dataset.path);
    let hit = items.find((i) => pathKey(i.dataset.path!) === this.current);
    if (!hit && this.current && !isPage(this.current)) {
      let best = 0;
      for (const i of this.tree.querySelectorAll<HTMLElement>(".nav-item")) {
        const p = i.dataset.path!;
        if (!isPage(p) && p.length > best && isInside(this.current, p)) {
          hit = i;
          best = p.length;
        }
      }
    }
    for (const it of items) it.classList.toggle("current", it === hit);
  }
}
