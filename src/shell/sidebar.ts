// Places (home folders, drives) and pinned favourites.

import type { Place, PlaceKind } from "../api";
import { el } from "../ui/common";
import { iconEl } from "../ui/icons";
import { pathKey, titleFor } from "./paths";

export interface SidebarCallbacks {
  open(path: string): void;
  openInNewTab(path: string): void;
  context(path: string, pinned: boolean, ev: MouseEvent): void;
  /** The Recent section was expanded / collapsed. */
  recentToggled(open: boolean): void;
}

const RECENT_SHOWN = 6;

const PLACE_ICON: Record<PlaceKind, string> = {
  home: "p-home", desktop: "p-desktop", documents: "p-documents", downloads: "p-downloads",
  pictures: "p-pictures", music: "p-music", videos: "p-videos", drive: "p-drive",
};

export class Sidebar {
  readonly el: HTMLDivElement;
  private placesBox: HTMLDivElement;
  private drivesBox: HTMLDivElement;
  private pinnedBox: HTMLDivElement;
  private pinnedSection: HTMLDivElement;
  private recentBox: HTMLDivElement;
  private recentSection: HTMLDivElement;
  private recentSig = "";
  private current = "";

  constructor(cb: SidebarCallbacks) {
    this.placesBox = el("div", { class: "sb-items" });
    this.drivesBox = el("div", { class: "sb-items" });
    this.pinnedBox = el("div", { class: "sb-items" });
    this.pinnedSection = el("div", { class: "sb-section" }, el("div", { class: "sb-title" }, "Pinned"), this.pinnedBox);
    this.recentBox = el("div", { class: "sb-items" });
    const recentTitle = el(
      "button",
      { class: "sb-title sb-toggle", "aria-expanded": "true", title: "Show / hide recent folders" },
      el("span", { class: "sb-chev" }, "▾"),
      "Recent",
    );
    this.recentSection = el("div", { class: "sb-section sb-recent" }, recentTitle, this.recentBox);
    recentTitle.addEventListener("click", () => {
      const open = this.recentSection.classList.toggle("collapsed") === false;
      recentTitle.setAttribute("aria-expanded", String(open));
      cb.recentToggled(open);
    });
    this.el = el(
      "nav",
      { class: "sidebar" },
      this.pinnedSection,
      this.recentSection,
      el("div", { class: "sb-section" }, el("div", { class: "sb-title" }, "Places"), this.placesBox),
      el("div", { class: "sb-section" }, el("div", { class: "sb-title" }, "Drives"), this.drivesBox),
    ) as HTMLDivElement;

    const itemOf = (t: EventTarget | null) => (t as HTMLElement).closest<HTMLElement>(".sb-item");
    this.el.addEventListener("click", (e) => {
      const it = itemOf(e.target);
      if (it?.dataset.path) cb.open(it.dataset.path);
    });
    this.el.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    this.el.addEventListener("auxclick", (e) => {
      const it = itemOf(e.target);
      if (e.button === 1 && it?.dataset.path) cb.openInNewTab(it.dataset.path);
    });
    this.el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const it = itemOf(e.target);
      if (it?.dataset.path) cb.context(it.dataset.path, it.dataset.pinned === "1", e);
    });
  }

  setPlaces(places: Place[]): void {
    const item = (p: Place) => this.item(p.path, p.name || titleFor(p.path), PLACE_ICON[p.kind] ?? "i-folder", false);
    this.placesBox.replaceChildren(...places.filter((p) => p.kind !== "drive").map(item));
    this.drivesBox.replaceChildren(...places.filter((p) => p.kind === "drive").map(item));
    this.highlight();
  }

  setPinned(paths: string[]): void {
    this.pinnedBox.replaceChildren(...paths.map((p) => this.item(p, titleFor(p), "p-star", true)));
    this.pinnedSection.style.display = paths.length ? "" : "none";
    this.highlight();
  }

  setRecent(paths: string[], open: boolean): void {
    const shown = paths.slice(0, RECENT_SHOWN);
    this.recentSection.classList.toggle("collapsed", !open);
    this.recentSection.querySelector(".sb-toggle")?.setAttribute("aria-expanded", String(open));
    this.recentSection.style.display = shown.length ? "" : "none";
    const sig = shown.join("|");
    if (sig === this.recentSig) return;
    this.recentSig = sig;
    this.recentBox.replaceChildren(...shown.map((p) => this.item(p, titleFor(p), "i-folder", false)));
    this.highlight();
  }

  setCurrent(path: string): void {
    this.current = pathKey(path);
    this.highlight();
  }

  private item(path: string, label: string, icon: string, pinned: boolean): HTMLElement {
    return el(
      "div",
      { class: "sb-item", "data-path": path, "data-pinned": pinned ? "1" : "0", title: path, role: "button", tabindex: -1 },
      el("span", { class: "sb-icon" }, iconEl(icon)),
      el("span", { class: "sb-label" }, label),
    );
  }

  private highlight(): void {
    for (const it of this.el.querySelectorAll<HTMLElement>(".sb-item")) {
      it.classList.toggle("current", pathKey(it.dataset.path ?? "") === this.current);
    }
  }
}
