// Navigation buttons, breadcrumb/editable address bar, filter box and view controls.

import { el } from "../ui/common";
import type { ViewMode } from "./filelist";
import { crumbs } from "./paths";

export interface ToolbarCallbacks {
  back(): void;
  forward(): void;
  up(): void;
  refresh(): void;
  navigate(path: string): void;
  crumbMiddle(path: string): void;
  filterChanged(text: string): void;
  /** Enter in the filter box; `deep` = search subfolders. */
  filterSubmit(deep: boolean): void;
  filterEscape(): void;
  setView(mode: ViewMode): void;
  togglePreview(): void;
  sortMenu(anchor: HTMLElement): void;
  aiSort(): void;
  overflow(anchor: HTMLElement): void;
  focusList(): void;
}

const FILTER_DEBOUNCE = 80;

function iconBtn(label: string, title: string, cls = ""): HTMLButtonElement {
  return el("button", { class: "tb-btn " + cls, title, "aria-label": title }, label);
}

export class Toolbar {
  readonly el: HTMLDivElement;
  private backBtn = iconBtn("←", "Back (Alt+←)");
  private fwdBtn = iconBtn("→", "Forward (Alt+→)");
  private upBtn = iconBtn("↑", "Up (Alt+↑)");
  private refreshBtn = iconBtn("⟳", "Refresh (F5)");
  private address: HTMLDivElement;
  private crumbBox: HTMLDivElement;
  private addrInput: HTMLInputElement;
  private filter: HTMLInputElement;
  private filterClear: HTMLButtonElement;
  private deepBtn: HTMLButtonElement;
  private detailsBtn = iconBtn("☰", "Details view", "seg");
  private gridBtn = iconBtn("▦", "Grid view", "seg");
  private previewBtn = iconBtn("◨", "Preview pane (Ctrl+P)");
  private sortBtn: HTMLButtonElement;
  private aiBtn: HTMLButtonElement;
  private moreBtn = iconBtn("⋯", "More");
  private path = "";
  private searchLabel: string | null = null;
  private filterTimer = 0;

  constructor(cb: ToolbarCallbacks) {
    this.backBtn.addEventListener("click", () => cb.back());
    this.fwdBtn.addEventListener("click", () => cb.forward());
    this.upBtn.addEventListener("click", () => cb.up());
    this.refreshBtn.addEventListener("click", () => cb.refresh());

    // address bar: breadcrumbs, click empty space (or Ctrl+L) to edit as text
    this.crumbBox = el("div", { class: "crumbs" });
    this.addrInput = el("input", { class: "addr-input", type: "text", spellcheck: "false", autocomplete: "off", "aria-label": "Address" });
    this.address = el("div", { class: "address" }, this.crumbBox, this.addrInput);
    this.address.addEventListener("click", (e) => {
      if (e.target === this.crumbBox || e.target === this.address) this.editAddress();
    });
    this.crumbBox.addEventListener("click", (e) => {
      const c = (e.target as HTMLElement).closest<HTMLElement>(".crumb");
      if (c?.dataset.path) cb.navigate(c.dataset.path);
    });
    this.crumbBox.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    this.crumbBox.addEventListener("auxclick", (e) => {
      const c = (e.target as HTMLElement).closest<HTMLElement>(".crumb");
      if (e.button === 1 && c?.dataset.path) cb.crumbMiddle(c.dataset.path);
    });
    this.addrInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const v = this.addrInput.value.trim().replace(/^"(.*)"$/, "$1");
        this.stopEditing();
        if (v) cb.navigate(v);
        cb.focusList();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.stopEditing();
        cb.focusList();
      }
    });
    this.addrInput.addEventListener("blur", () => this.stopEditing());

    // filter / search
    this.filter = el("input", {
      class: "filter-input",
      type: "text",
      spellcheck: "false",
      autocomplete: "off",
      placeholder: "Filter  ·  Shift+Enter searches subfolders",
      "aria-label": "Filter",
    });
    this.filterClear = el("button", { class: "filter-clear", title: "Clear filter (Esc)", "aria-label": "Clear filter" }, "✕");
    this.deepBtn = el("button", { class: "filter-deep", title: "Search subfolders (Shift+Enter)" }, "Search");
    const filterBox = el("div", { class: "filter" }, el("span", { class: "filter-icon" }, "⌕"), this.filter, this.filterClear, this.deepBtn);
    this.filter.addEventListener("input", () => {
      this.syncFilterUi();
      clearTimeout(this.filterTimer);
      this.filterTimer = window.setTimeout(() => cb.filterChanged(this.filter.value), FILTER_DEBOUNCE);
    });
    this.filter.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(this.filterTimer);
        cb.filterChanged(this.filter.value);
        cb.filterSubmit(e.shiftKey);
      } else if (e.key === "Escape") {
        e.preventDefault();
        cb.filterEscape();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        cb.focusList();
      }
    });
    this.filterClear.addEventListener("click", () => {
      this.setFilter("");
      clearTimeout(this.filterTimer);
      cb.filterChanged("");
      this.filter.focus();
    });
    this.deepBtn.addEventListener("click", () => {
      clearTimeout(this.filterTimer);
      cb.filterChanged(this.filter.value);
      cb.filterSubmit(true);
    });

    // view controls
    this.detailsBtn.addEventListener("click", () => cb.setView("details"));
    this.gridBtn.addEventListener("click", () => cb.setView("grid"));
    this.previewBtn.addEventListener("click", () => cb.togglePreview());
    this.sortBtn = el("button", { class: "tb-btn sort-btn", title: "Sort & group" }, el("span", {}, "⇅"), el("span", { class: "sort-btn-label" }, "Sort"));
    this.sortBtn.addEventListener("click", () => cb.sortMenu(this.sortBtn));
    this.aiBtn = el("button", { class: "tb-btn ai-btn", title: "AI Sort selection (Ctrl+Shift+A)" }, el("span", { class: "spark" }, "✨"), "AI Sort");
    this.aiBtn.addEventListener("click", () => cb.aiSort());
    this.moreBtn.addEventListener("click", () => cb.overflow(this.moreBtn));

    this.el = el(
      "div",
      { class: "toolbar" },
      el("div", { class: "tb-group nav" }, this.backBtn, this.fwdBtn, this.upBtn, this.refreshBtn),
      this.address,
      filterBox,
      el("div", { class: "tb-group seg-group" }, this.detailsBtn, this.gridBtn),
      this.sortBtn,
      this.previewBtn,
      this.aiBtn,
      this.moreBtn,
    );
    this.syncFilterUi();
  }

  setPath(path: string, searchLabel: string | null): void {
    this.path = path;
    this.searchLabel = searchLabel;
    if (this.address.classList.contains("editing")) return;
    this.renderCrumbs();
  }

  setNav(canBack: boolean, canFwd: boolean, canUp: boolean): void {
    this.backBtn.disabled = !canBack;
    this.fwdBtn.disabled = !canFwd;
    this.upBtn.disabled = !canUp;
  }

  setFilter(text: string): void {
    if (this.filter.value !== text) this.filter.value = text;
    this.syncFilterUi();
  }

  setSearchMode(on: boolean): void {
    this.filter.classList.toggle("searching", on);
    this.filter.placeholder = on ? "Search subfolders…" : "Filter  ·  Shift+Enter searches subfolders";
  }

  setView(mode: ViewMode, previewOn: boolean): void {
    this.detailsBtn.classList.toggle("on", mode === "details");
    this.gridBtn.classList.toggle("on", mode === "grid");
    this.previewBtn.classList.toggle("on", previewOn);
  }

  setSortLabel(label: string): void {
    (this.sortBtn.querySelector(".sort-btn-label") as HTMLElement).textContent = label;
  }

  setAiEnabled(on: boolean): void {
    this.aiBtn.disabled = !on;
  }

  focusFilter(): void {
    this.filter.focus();
    this.filter.select();
  }

  editAddress(): void {
    this.address.classList.add("editing");
    this.addrInput.value = this.path;
    this.addrInput.focus();
    this.addrInput.select();
  }

  private stopEditing(): void {
    if (!this.address.classList.contains("editing")) return;
    this.address.classList.remove("editing");
    this.renderCrumbs();
  }

  private syncFilterUi(): void {
    const has = this.filter.value.length > 0;
    this.filterClear.style.display = has ? "" : "none";
    this.deepBtn.style.display = has ? "" : "none";
  }

  private renderCrumbs(): void {
    const parts = crumbs(this.path);
    const nodes: Node[] = [];
    if (this.searchLabel) nodes.push(el("span", { class: "crumb-search" }, this.searchLabel));
    parts.forEach((c, i) => {
      if (i > 0) nodes.push(el("span", { class: "crumb-sep" }, "›"));
      nodes.push(el("button", { class: "crumb" + (i === parts.length - 1 ? " last" : ""), "data-path": c.path, title: c.path }, c.label));
    });
    this.crumbBox.replaceChildren(...nodes);
    // keep the deepest part visible when the path overflows
    this.crumbBox.scrollLeft = this.crumbBox.scrollWidth;
  }
}
