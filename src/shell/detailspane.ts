// Explorer's details pane: big thumbnail, name, Share, then the properties Windows lists for
// that file type.

import { api, type Entry } from "../api";
import { el, fl, formatDate, formatSize } from "../ui/common";
import { entryIcon, nativeIcons } from "../ui/icons";
import { dirname, isPage } from "./paths";
import { placeIcon } from "./tabs";
import { displayName, typeName } from "./types";

export interface DetailsPaneCallbacks {
  share(entries: Entry[]): void;
  properties(entries: Entry[]): void;
}

export class DetailsPane {
  private root = el("div", { class: "dp" });
  private seq = 0;
  private sig = "";

  constructor(host: HTMLElement, private cb: DetailsPaneCallbacks) {
    host.append(this.root);
  }

  clear(): void {
    this.seq++;
    this.sig = "";
    this.root.replaceChildren();
  }

  /** `folder` is the current location, shown when nothing is selected. */
  show(sel: Entry[], folder: Entry, title: string, count: number): void {
    const one = sel.length === 1 ? sel[0] : null;
    const sig = one ? `${one.path}|${one.modified}|${one.size}` : `${sel.length}|${folder.path}|${count}|${sel.reduce((n, e) => n + e.size, 0)}`;
    if (sig === this.sig) return;
    this.sig = sig;
    const seq = ++this.seq;
    if (one) this.showOne(one, seq);
    else if (sel.length) this.showMany(sel);
    else this.showFolder(folder, title, count);
  }

  private hero(e: Entry, icon = 96): HTMLElement {
    const box = el("div", { class: "dp-hero" });
    const ic = el("span", { class: "dp-hero-icon", style: `font-size:${icon}px` }, isPage(e.path) ? placeIcon(e.path, icon) : entryIcon(e, icon));
    box.append(ic);
    if (nativeIcons() && !isPage(e.path)) {
      const img = el("img", { class: "dp-thumb", alt: "", draggable: "false", decoding: "async" });
      img.addEventListener("load", () => {
        ic.remove();
        box.classList.add("has-thumb");
      });
      img.addEventListener("error", () => img.remove());
      img.src = api.thumbUrl(e.path, 512, e.modified);
      box.append(img);
    }
    return box;
  }

  private showFolder(folder: Entry, title: string, count: number): void {
    this.root.replaceChildren(
      this.hero(folder),
      el("div", { class: "dp-body" },
        el("div", { class: "dp-title" }, `${title} (${count.toLocaleString()} item${count === 1 ? "" : "s"})`),
        el("div", { class: "dp-card" }, fl(""), el("span", {}, "Select a single file to get more information and share your content."))),
    );
  }

  private showMany(sel: Entry[]): void {
    const bytes = sel.reduce((n, e) => n + e.size, 0);
    const files = sel.filter((e) => !e.isDir).length;
    const stack = el("div", { class: "dp-hero dp-stack" }, ...sel.slice(0, 3).map((e) => el("span", { class: "dp-hero-icon", style: "font-size:64px" }, entryIcon(e, 64))));
    const types = new Set(sel.map(typeName));
    this.root.replaceChildren(
      stack,
      el("div", { class: "dp-body" },
        el("div", { class: "dp-title" }, `${sel.length.toLocaleString()} items selected`),
        this.shareButton(sel),
        this.rows([
          ["Type", types.size === 1 ? [...types][0] : "Multiple types"],
          ["Total size", files ? formatSize(bytes) : ""],
          ["File location", sel.every((e) => dirname(e.path) === dirname(sel[0].path)) ? dirname(sel[0].path) : "Various folders"],
        ])),
    );
  }

  private showOne(e: Entry, seq: number): void {
    const size = e.isDir ? "" : formatSize(e.size);
    const base: [string, string][] = [
      ["Type", typeName(e)],
      ["Size", size],
      ["File location", dirname(e.original ?? e.path)],
      ["Date modified", formatDate(e.modified)],
    ];
    const table = el("div", {});
    table.append(this.rows(base));
    const props = el("button", { class: "dp-props" }, fl(""), "Properties");
    props.addEventListener("click", () => this.cb.properties([e]));
    this.root.replaceChildren(
      this.hero(e),
      el("div", { class: "dp-body" },
        el("div", { class: "dp-head" }, el("span", { class: "dp-head-icon" }, entryIcon(e, 32)), el("div", { class: "dp-title", title: e.name }, displayName(e))),
        e.isDir ? null : this.shareButton([e]),
        el("div", { class: "dp-h" }, "Details"),
        table,
        props),
    );
    if (e.original) return;
    // the full list for this type, formatted by Windows
    window.setTimeout(() => {
      if (seq !== this.seq) return;
      api.itemDetails(e.path).then(
        (list) => {
          if (seq !== this.seq || !list.length) return;
          const have = new Set(base.map((b) => b[0].toLowerCase()));
          const extra = list.filter((p) => !have.has(p.label.toLowerCase()) && !/^(name|folder path|availability|offline|computer|shared)/i.test(p.label));
          table.replaceChildren(this.rows([...base, ...extra.map((p): [string, string] => [p.label, p.value])]));
        },
        () => {},
      );
    }, 120);
  }

  private shareButton(sel: Entry[]): HTMLElement {
    const b = el("button", { class: "dp-share" }, fl(""), "Share");
    b.addEventListener("click", () => this.cb.share(sel));
    return b;
  }

  private rows(list: [string, string][]): HTMLElement {
    return el("dl", { class: "dp-rows" }, ...list.filter(([, v]) => v).flatMap(([k, v]) => [el("dt", {}, k), el("dd", { title: v }, v)]));
  }
}
