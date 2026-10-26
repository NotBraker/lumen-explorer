// Chrome-like tab strip. Tabs are few, so a full re-render on change is cheap.

import { el } from "../ui/common";
import { iconEl } from "../ui/icons";
import { titleFor } from "./paths";
import type { Tab } from "./state";

export interface TabStripCallbacks {
  onActivate(t: Tab): void;
  onClose(t: Tab): void;
  onNew(): void;
}

export function tabTitle(t: Tab): string {
  return t.search ? `Search: ${t.search.query}` : titleFor(t.path);
}

export class TabStrip {
  readonly el: HTMLDivElement;
  private list: HTMLDivElement;

  constructor(private cb: TabStripCallbacks) {
    this.list = el("div", { class: "tabs", role: "tablist" });
    const add = el("button", { class: "tab-new", title: "New tab (Ctrl+T)", "aria-label": "New tab" }, "+");
    add.addEventListener("click", () => cb.onNew());
    this.el = el("div", { class: "tabstrip" }, this.list, add, el("div", { class: "tab-drag-space" }));
    this.list.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
  }

  render(tabs: Tab[], active: Tab): void {
    this.list.replaceChildren(
      ...tabs.map((t) => {
        const title = tabTitle(t);
        const close = el("button", { class: "tab-close", title: "Close tab (Ctrl+W)", "aria-label": "Close tab" }, "✕");
        const node = el(
          "div",
          { class: "tab" + (t === active ? " active" : ""), role: "tab", title: t.search ? title : t.path, "aria-selected": t === active ? "true" : "false" },
          el("span", { class: "tab-icon" }, iconEl(t.search ? "p-search" : "i-folder")),
          el("span", { class: "tab-title" }, title),
          close,
        );
        node.addEventListener("pointerdown", (e) => {
          if (e.button === 0 && e.target !== close) this.cb.onActivate(t);
        });
        node.addEventListener("auxclick", (e) => {
          if (e.button === 1) this.cb.onClose(t);
        });
        close.addEventListener("click", (e) => {
          e.stopPropagation();
          this.cb.onClose(t);
        });
        return node;
      }),
    );
    this.list.classList.toggle("single", tabs.length === 1);
  }
}
