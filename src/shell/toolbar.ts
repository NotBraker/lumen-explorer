// The two bars under the tabs: navigation + address + search, and the command bar.

import { api } from "../api";
import { el, fl } from "../ui/common";
import { showMenu, type MenuAction, type MenuItem } from "./contextmenu";
import { crumbs, isPage, titleFor } from "./paths";
import { placeIcon } from "./tabs";
import { viewGlyph } from "./types";

export interface ToolbarCallbacks {
  back(): void;
  forward(): void;
  up(): void;
  refresh(): void;
  /** Right-click on back / forward: the history list. */
  history(anchor: HTMLElement): void;
  navigate(path: string): void;
  /** Text typed into the address bar. */
  go(text: string): void;
  crumbMiddle(path: string): void;
  /** Contents of a breadcrumb arrow's menu ("" = the root arrow). */
  crumbMenu(path: string): Promise<MenuItem[]>;
  /** Previously typed / visited addresses. */
  addressHistory(): string[];
  filterChanged(text: string): void;
  /** Enter in the search box; `deep` = search subfolders. */
  filterSubmit(deep: boolean): void;
  filterEscape(): void;
  newMenu(anchor: HTMLElement): void;
  command(id: CommandId): void;
  sortMenu(anchor: HTMLElement): void;
  viewMenu(anchor: HTMLElement): void;
  overflow(anchor: HTMLElement): void;
  togglePane(): void;
  aiSort(): void;
  focusList(): void;
}

export type CommandId = "cut" | "copy" | "paste" | "rename" | "share" | "delete";

const FILTER_DEBOUNCE = 80;

function iconBtn(glyph: string, title: string, cls = ""): HTMLButtonElement {
  return el("button", { class: "tb-btn " + cls, title, "aria-label": title }, fl(glyph));
}

/** Labelled command-bar button. */
function cmdBtn(icon: Node, label: string, title: string, cls = "", drop = true): HTMLButtonElement {
  return el("button", { class: "cmd-btn " + cls, title, "aria-label": title }, icon, el("span", { class: "cmd-label" }, label), drop ? fl("", "cmd-drop") : null);
}

export class Toolbar {
  readonly el: HTMLDivElement;
  private backBtn = iconBtn("", "Back (Alt+Left arrow)", "nav");
  private fwdBtn = iconBtn("", "Forward (Alt+Right arrow)", "nav");
  private upBtn = iconBtn("", "Up (Alt+Up arrow)", "nav");
  private refreshBtn = iconBtn("", "Refresh (F5)", "nav");
  private address: HTMLDivElement;
  private crumbBox: HTMLDivElement;
  private addrInput: HTMLInputElement;
  private suggest: HTMLDivElement;
  private suggestSeq = 0;
  private filter: HTMLInputElement;
  private filterClear: HTMLButtonElement;
  private deepBtn: HTMLButtonElement;
  private cmds = new Map<CommandId, HTMLButtonElement>();
  private newBtn: HTMLButtonElement;
  private sortBtn: HTMLButtonElement;
  private viewBtn: HTMLButtonElement;
  private extras = el("div", { class: "cmd-extras" });
  private aiBtn: HTMLButtonElement;
  private moreBtn = iconBtn("", "See more", "more");
  private paneBtn: HTMLButtonElement;
  private path = "";
  private searchLabel: string | null = null;
  private filterTimer = 0;

  constructor(private cb: ToolbarCallbacks) {
    this.backBtn.addEventListener("click", () => cb.back());
    this.fwdBtn.addEventListener("click", () => cb.forward());
    for (const b of [this.backBtn, this.fwdBtn]) {
      b.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        cb.history(b);
      });
    }
    this.upBtn.addEventListener("click", () => cb.up());
    this.refreshBtn.addEventListener("click", () => cb.refresh());

    // address bar: breadcrumbs, click empty space (or Ctrl+L) to edit as text
    this.crumbBox = el("div", { class: "crumbs" });
    this.addrInput = el("input", { class: "addr-input", type: "text", spellcheck: "false", autocomplete: "off", "aria-label": "Address bar" });
    this.suggest = el("div", { class: "addr-suggest", role: "listbox" });
    this.address = el("div", { class: "address" }, this.crumbBox, this.addrInput, this.suggest);
    this.address.addEventListener("click", (e) => {
      if (e.target === this.crumbBox || e.target === this.address) this.editAddress();
    });
    this.address.addEventListener("contextmenu", (e) => {
      if (e.target === this.addrInput) return;
      e.preventDefault();
      showMenu(
        [
          { label: "Copy address", icon: "", action: () => void navigator.clipboard.writeText(this.path) },
          { label: "Edit address", icon: "", action: () => this.editAddress() },
        ],
        { x: e.clientX, y: e.clientY },
      );
    });
    this.crumbBox.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const sep = t.closest<HTMLElement>(".crumb-sep");
      if (sep) {
        void cb.crumbMenu(sep.dataset.path ?? "").then((items) => showMenu(items, sep));
        return;
      }
      const c = t.closest<HTMLElement>(".crumb");
      if (c?.dataset.path) cb.navigate(c.dataset.path);
    });
    this.crumbBox.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    this.crumbBox.addEventListener("auxclick", (e) => {
      const c = (e.target as HTMLElement).closest<HTMLElement>(".crumb");
      if (e.button === 1 && c?.dataset.path) cb.crumbMiddle(c.dataset.path);
    });
    this.addrInput.addEventListener("input", () => void this.updateSuggest());
    this.addrInput.addEventListener("keydown", (e) => {
      const items = [...this.suggest.children] as HTMLElement[];
      const on = items.findIndex((i) => i.classList.contains("on"));
      if (e.key === "Enter") {
        e.preventDefault();
        const v = (on >= 0 ? items[on].dataset.value! : this.addrInput.value).trim();
        this.stopEditing();
        if (v) cb.go(v);
        cb.focusList();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.stopEditing();
        cb.focusList();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length) {
        e.preventDefault();
        const n = (on + (e.key === "ArrowDown" ? 1 : on < 0 ? 0 : -1) + items.length) % items.length;
        items.forEach((i, k) => i.classList.toggle("on", k === n));
        items[n].scrollIntoView({ block: "nearest" });
        this.addrInput.value = items[n].dataset.value!;
      }
    });
    this.addrInput.addEventListener("blur", () => this.stopEditing());
    this.suggest.addEventListener("pointerdown", (e) => {
      const it = (e.target as HTMLElement).closest<HTMLElement>("[data-value]");
      if (!it) return;
      e.preventDefault();
      const v = it.dataset.value!;
      this.stopEditing();
      cb.go(v);
    });

    // search: typing filters this folder, Enter searches subfolders
    this.filter = el("input", { class: "filter-input", type: "text", spellcheck: "false", autocomplete: "off", "aria-label": "Search" });
    this.filterClear = el("button", { class: "filter-clear", title: "Clear (Esc)", "aria-label": "Clear search" }, fl(""));
    this.deepBtn = el("button", { class: "filter-deep", title: "Search subfolders (Enter)", "aria-label": "Search" }, fl(""));
    const filterBox = el("div", { class: "filter" }, this.filter, this.filterClear, this.deepBtn);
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
        cb.filterSubmit(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        cb.filterEscape();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        cb.focusList();
      }
    });
    this.filterClear.addEventListener("click", () => {
      clearTimeout(this.filterTimer);
      cb.filterEscape();
      this.filter.focus();
    });
    this.deepBtn.addEventListener("click", () => {
      clearTimeout(this.filterTimer);
      if (!this.filter.value) {
        this.filter.focus();
        return;
      }
      cb.filterChanged(this.filter.value);
      cb.filterSubmit(true);
    });

    // command bar
    this.newBtn = cmdBtn(fl(""), "New", "New", "new");
    this.newBtn.addEventListener("click", () => cb.newMenu(this.newBtn));
    const cmd = (id: CommandId, glyph: string, title: string) => {
      const b = iconBtn(glyph, title, "cmd-icon c-" + id);
      b.addEventListener("click", () => cb.command(id));
      this.cmds.set(id, b);
      return b;
    };
    this.sortBtn = cmdBtn(fl(""), "Sort", "Sort and group options", "sort");
    this.sortBtn.addEventListener("click", () => cb.sortMenu(this.sortBtn));
    this.viewBtn = cmdBtn(viewGlyph(), "View", "Layout and view options", "view");
    this.viewBtn.addEventListener("click", () => cb.viewMenu(this.viewBtn));
    this.aiBtn = cmdBtn(fl(""), "AI Sort", "AI Sort selection (Ctrl+Shift+A)", "ai", false);
    this.aiBtn.addEventListener("click", () => cb.aiSort());
    this.moreBtn.addEventListener("click", () => cb.overflow(this.moreBtn));
    this.paneBtn = cmdBtn(fl(""), "Details", "Show or hide the pane", "pane", false);
    this.paneBtn.addEventListener("click", () => cb.togglePane());

    const sep = () => el("span", { class: "cmd-sep" });
    this.el = el(
      "div",
      { class: "toolbars" },
      el("div", { class: "addressbar" }, this.backBtn, this.fwdBtn, this.upBtn, this.refreshBtn, this.address, filterBox),
      el(
        "div",
        { class: "cmdbar", role: "toolbar", "aria-label": "Command bar" },
        this.newBtn,
        sep(),
        cmd("cut", "", "Cut (Ctrl+X)"),
        cmd("copy", "", "Copy (Ctrl+C)"),
        cmd("paste", "", "Paste (Ctrl+V)"),
        cmd("rename", "", "Rename (F2)"),
        cmd("share", "", "Share"),
        cmd("delete", "", "Delete (Delete)"),
        sep(),
        this.sortBtn,
        this.viewBtn,
        sep(),
        this.extras,
        this.aiBtn,
        this.moreBtn,
        el("span", { class: "cmd-space" }),
        this.paneBtn,
      ),
    );
    this.syncFilterUi();
  }

  setPath(path: string, searchLabel: string | null): void {
    this.path = path;
    this.searchLabel = searchLabel;
    this.filter.placeholder = `Search ${titleFor(path)}`;
    if (this.address.classList.contains("editing")) return;
    this.renderCrumbs();
  }

  setNav(canBack: boolean, canFwd: boolean, canUp: boolean, upTo: string): void {
    this.backBtn.disabled = !canBack;
    this.fwdBtn.disabled = !canFwd;
    this.upBtn.disabled = !canUp;
    this.upBtn.title = upTo ? `Up to "${upTo}" (Alt+Up arrow)` : "Up (Alt+Up arrow)";
  }

  setFilter(text: string): void {
    if (this.filter.value !== text) this.filter.value = text;
    this.syncFilterUi();
  }

  get filterText(): string {
    return this.filter.value;
  }

  setSearchMode(on: boolean): void {
    this.filter.classList.toggle("searching", on);
  }

  setEnabled(id: CommandId | "new", on: boolean): void {
    const b = id === "new" ? this.newBtn : this.cmds.get(id)!;
    b.disabled = !on;
  }

  setAiEnabled(on: boolean): void {
    this.aiBtn.disabled = !on;
  }

  setPane(active: "off" | "details" | "preview", last: "details" | "preview"): void {
    this.paneBtn.classList.toggle("on", active !== "off");
    this.paneBtn.querySelector(".cmd-label")!.textContent = (active === "off" ? last : active) === "preview" ? "Preview" : "Details";
  }

  /** Commands that depend on the selection ("Extract all", "Rotate left"…). */
  setExtras(items: MenuAction[]): void {
    const sig = items.map((i) => i.label + !!i.disabled).join("|");
    if (this.extras.dataset.sig === sig) {
      // same buttons, fresh actions
      (this.extras as unknown as { _items: MenuAction[] })._items = items;
      return;
    }
    this.extras.dataset.sig = sig;
    (this.extras as unknown as { _items: MenuAction[] })._items = items;
    this.extras.replaceChildren(
      ...items.map((it, i) => {
        const b = cmdBtn(fl(it.icon ?? ""), it.label, it.label, "", false);
        b.disabled = !!it.disabled;
        b.addEventListener("click", () => (this.extras as unknown as { _items: MenuAction[] })._items[i]?.action?.());
        return b;
      }),
    );
    if (items.length) this.extras.append(el("span", { class: "cmd-sep" }));
  }

  focusFilter(): void {
    this.filter.focus();
    this.filter.select();
  }

  editAddress(): void {
    this.address.classList.add("editing");
    this.addrInput.value = isPage(this.path) ? titleFor(this.path) : this.path;
    this.addrInput.focus();
    this.addrInput.select();
  }

  /** F4: the address box with its history open. */
  showHistory(): void {
    this.editAddress();
    this.fillSuggest(this.cb.addressHistory());
  }

  private stopEditing(): void {
    this.suggestSeq++;
    this.fillSuggest([]);
    if (!this.address.classList.contains("editing")) return;
    this.address.classList.remove("editing");
    this.renderCrumbs();
  }

  private fillSuggest(values: string[]): void {
    this.suggest.replaceChildren(
      ...values.slice(0, 12).map((v) => el("div", { class: "addr-opt", role: "option", "data-value": v }, el("span", { class: "nav-icon" }, placeIcon(v)), v)),
    );
    this.suggest.classList.toggle("on", values.length > 0);
  }

  /** Folder names that complete the typed path, then matching history. */
  private async updateSuggest(): Promise<void> {
    const seq = ++this.suggestSeq;
    const v = this.addrInput.value.trim().replace(/^"/, "");
    const out: string[] = [];
    const low = v.toLowerCase();
    const cut = Math.max(v.lastIndexOf("\\"), v.lastIndexOf("/"));
    if (/^[a-z]:[\\/]/i.test(v) && cut >= 2) {
      try {
        const base = v.slice(0, cut + 1);
        const rest = v.slice(cut + 1).toLowerCase();
        const l = await api.listDir(base, false);
        out.push(...l.entries.filter((e) => e.isDir && e.name.toLowerCase().startsWith(rest)).map((e) => e.path).sort());
      } catch {
        /* not a folder yet */
      }
    }
    if (seq !== this.suggestSeq) return;
    if (v) for (const h of this.cb.addressHistory()) if (h.toLowerCase().includes(low) && !out.includes(h)) out.push(h);
    this.fillSuggest(v ? out : []);
  }

  private syncFilterUi(): void {
    this.filterClear.style.display = this.filter.value.length > 0 ? "" : "none";
  }

  private renderCrumbs(): void {
    const parts = crumbs(this.path);
    const nodes: Node[] = [el("span", { class: "crumb-icon" }, isPage(this.path) ? placeIcon(this.path) : fl(""))];
    const sep = (path: string) => el("button", { class: "crumb-sep", "data-path": path, "aria-label": "Show folders", tabindex: -1 }, fl(""));
    nodes.push(sep(""));
    if (this.searchLabel) nodes.push(el("span", { class: "crumb-search" }, this.searchLabel), sep(this.path));
    parts.forEach((c) => {
      nodes.push(el("button", { class: "crumb", "data-path": c.path, title: isPage(c.path) ? c.label : c.path }, c.label));
      if (!isPage(c.path) || c.path === "thispc:" || c.path === "network:") nodes.push(sep(c.path));
    });
    this.crumbBox.replaceChildren(...nodes);
    // keep the deepest part visible when the path overflows
    this.crumbBox.scrollLeft = this.crumbBox.scrollWidth;
  }
}
