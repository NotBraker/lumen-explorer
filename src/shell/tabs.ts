// Title bar: tab strip plus window buttons. Tabs are few, so a full re-render is cheap.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { el, fl } from "../ui/common";
import { iconEl, shellIcon } from "../ui/icons";
import { isPage, PAGE_ICON, titleFor } from "./paths";
import type { Tab } from "./state";

export interface TabStripCallbacks {
  onActivate(t: Tab): void;
  onClose(t: Tab): void;
  onNew(): void;
  onMove(t: Tab, to: number): void;
  onContext(t: Tab, ev: MouseEvent): void;
}

export function tabTitle(t: Tab): string {
  return t.search ? `${t.search.query} - Search Results in ${titleFor(t.search.root)}` : titleFor(t.path);
}

/** Icon for a location (folder, drive or page). */
export function placeIcon(path: string, px = 16): Node {
  if (isPage(path)) return shellIcon(PAGE_ICON[path][0], px, PAGE_ICON[path][1]);
  const own = /^[a-z]:\\?$/i.test(path);
  return shellIcon(path, px, own ? "p-drive" : "i-folder");
}

function winButton(cls: string, glyph: string, label: string, run: () => void): HTMLButtonElement {
  const b = el("button", { class: "win-btn " + cls, title: label, "aria-label": label, tabindex: -1 }, fl(glyph));
  b.addEventListener("click", run);
  return b;
}

export class TabStrip {
  readonly el: HTMLDivElement;
  private list: HTMLDivElement;

  constructor(private cb: TabStripCallbacks) {
    this.list = el("div", { class: "tabs", role: "tablist" });
    const add = el("button", { class: "tab-new", title: "Add new tab (Ctrl+T)", "aria-label": "Add new tab" }, fl(""));
    add.addEventListener("click", () => cb.onNew());
    const space = el("div", { class: "tab-drag-space", "data-tauri-drag-region": true });
    const controls = el("div", { class: "win-controls" });
    this.el = el("div", { class: "tabstrip", "data-tauri-drag-region": true }, this.list, add, space, controls);
    this.list.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    this.list.addEventListener("wheel", (e) => {
      this.list.scrollLeft += e.deltaY;
    }, { passive: true });
    this.windowButtons(controls);
  }

  private windowButtons(host: HTMLElement): void {
    const win = getCurrentWindow();
    const max = winButton("max", "", "Maximize", () => void win.toggleMaximize());
    host.append(
      winButton("min", "", "Minimize", () => void win.minimize()),
      max,
      winButton("close", "", "Close", () => void win.close()),
    );
    const sync = () =>
      win.isMaximized().then((on) => {
        max.firstElementChild!.textContent = on ? "" : "";
        max.title = on ? "Restore" : "Maximize";
        document.body.classList.toggle("maximized", on);
      }, () => {});
    window.addEventListener("resize", () => void sync());
    void sync();
    window.addEventListener("focus", () => document.body.classList.remove("inactive"));
    window.addEventListener("blur", () => document.body.classList.add("inactive"));
  }

  /** Path of the tab under an element (drag & drop onto tabs). */
  tabAt(t: Element): HTMLElement | null {
    return t.closest<HTMLElement>(".tab");
  }

  render(tabs: Tab[], active: Tab): void {
    this.list.replaceChildren(
      ...tabs.map((t) => {
        const title = tabTitle(t);
        const close = el("button", { class: "tab-close", title: "Close tab (Ctrl+W)", "aria-label": "Close tab", tabindex: -1 }, fl(""));
        const node = el(
          "div",
          {
            class: "tab" + (t === active ? " active" : ""),
            role: "tab",
            title: t.search ? title : t.path,
            "aria-selected": t === active ? "true" : "false",
            "data-id": t.id,
          },
          el("span", { class: "tab-icon" }, t.search ? iconEl("p-search") : placeIcon(t.path)),
          el("span", { class: "tab-title" }, title),
          close,
        );
        node.addEventListener("pointerdown", (e) => {
          if (e.button !== 0 || close.contains(e.target as Node)) return;
          this.drag(e, t, tabs);
          this.cb.onActivate(t);
        });
        node.addEventListener("auxclick", (e) => {
          if (e.button === 1) this.cb.onClose(t);
        });
        node.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          this.cb.onContext(t, e);
        });
        close.addEventListener("click", (e) => {
          e.stopPropagation();
          this.cb.onClose(t);
        });
        return node;
      }),
    );
    this.list.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  /** Drag to reorder. The strip re-renders on activation, so the node is looked up by id. */
  private drag(down: PointerEvent, t: Tab, tabs: Tab[]): void {
    const x0 = down.clientX;
    let dragging = false;
    let to = tabs.indexOf(t);
    const move = (e: PointerEvent) => {
      if (!dragging && Math.abs(e.clientX - x0) < 8) return;
      dragging = true;
      const node = this.list.querySelector<HTMLElement>(`.tab[data-id="${t.id}"]`);
      if (!node) return;
      node.style.transform = `translateX(${e.clientX - x0}px)`;
      node.classList.add("dragging");
      const w = node.offsetWidth || 1;
      to = Math.max(0, Math.min(tabs.length - 1, tabs.indexOf(t) + Math.round((e.clientX - x0) / w)));
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      if (dragging) this.cb.onMove(t, to);
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  }
}
