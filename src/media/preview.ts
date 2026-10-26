// Side preview pane. One player at a time; the previous one is always disposed first.
import "./media.css";
import { api, type Entry } from "../api";
import { kindOf } from "../kinds";
import { entryIcon } from "../ui/icons";
import { el, errMsg, formatDate, formatSize } from "../ui/common";
import { createPlayer, glyphFor, isPdf, type Player } from "./player";
import { openZipViewer } from "../tools/index";

const ZIP_NAMES = 50;

export interface PreviewPane {
  /** Show an entry (or clear with null). Must release any previous media element. */
  show(entry: Entry | null): void;
  destroy(): void;
}

/** Delay before building heavy players so fast arrow-key scrolling doesn't spin up decoders. */
const SETTLE_MS = 110;

export function createPreviewPane(container: HTMLElement): PreviewPane {
  const root = el("div", { class: "lm-preview" });
  container.append(root);
  let player: Player | null = null;
  let timer: number | undefined;
  let current: Entry | null | undefined;
  let destroyed = false;

  const clear = () => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (player) { player.dispose(); player = null; }
    root.replaceChildren();
  };

  const renderEmpty = () => {
    root.append(el("div", { class: "lm-preview-empty" },
      el("div", { class: "lm-preview-empty-glyph" }, "👁"),
      el("div", {}, "Select a file to preview")));
  };

  const metaBlock = (entry: Entry) => {
    const kind = kindOf(entry.ext, entry.isDir);
    const rows: [string, string][] = [["Kind", entry.isDir ? "Folder" : `${entry.ext ? entry.ext.toUpperCase() + " · " : ""}${kind}`]];
    if (!entry.isDir) rows.push(["Size", formatSize(entry.size)]);
    if (entry.modified) rows.push(["Modified", formatDate(entry.modified)]);
    rows.push(["Path", entry.path]);
    return el("dl", { class: "lm-meta lm-preview-meta" }, ...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", { title: v }, v)]));
  };

  const render = (entry: Entry) => {
    const head = el("div", { class: "lm-preview-head" },
      el("span", { class: "lm-preview-glyph" }, glyphFor(entry)),
      el("span", { class: "lm-preview-name", title: entry.name }, entry.name));
    root.append(head);

    if (entry.isDir) {
      root.append(
        el("div", { class: "lm-preview-folder" },
          el("div", { class: "lm-preview-folder-glyph" }, entryIcon(entry)),
          el("div", { class: "lm-hint" }, "Double-click or press Enter to open")),
        metaBlock(entry));
      return;
    }

    const body = el("div", { class: "lm-preview-body" });
    const meta = metaBlock(entry);
    root.append(body, meta);
    const kind = kindOf(entry.ext);
    if (entry.ext === "zip") {
      timer = window.setTimeout(() => { timer = undefined; renderZip(entry, body); }, SETTLE_MS);
      return;
    }
    const heavy = kind === "video" || kind === "audio" || kind === "image" || kind === "code" || kind === "text" || isPdf(entry);
    const build = () => {
      timer = undefined;
      if (destroyed || current !== entry) return;
      player = createPlayer(entry, { mode: "compact", ownKeys: true, lite: true });
      body.append(player.root);
    };
    if (heavy) timer = window.setTimeout(build, SETTLE_MS);
    else build();
  };

  /** Zip summary: item count, uncompressed size and the first names. */
  const renderZip = (entry: Entry, body: HTMLElement) => {
    if (destroyed || current !== entry) return;
    const status = el("div", { class: "lm-hint" }, "Reading archive…");
    const browse = el("button", { class: "lm-btn", type: "button" }, "Browse contents");
    browse.addEventListener("click", () => openZipViewer(entry));
    const box = el("div", { class: "lm-zip" }, status);
    body.append(box);
    api.listZip(entry.path, 200).then((z) => {
      if (destroyed || current !== entry) return;
      const files = z.entries.filter((e) => !e.isDir);
      const count = `${files.length.toLocaleString()}${z.truncated ? "+" : ""} item${files.length === 1 && !z.truncated ? "" : "s"}`;
      status.textContent = `${count} · ${formatSize(z.totalSize)} uncompressed`;
      const ul = el("ul", { class: "lm-zip-list" }, ...z.entries.slice(0, ZIP_NAMES).map((e) =>
        el("li", { title: e.name, class: e.isDir ? "lm-zip-dir" : "" }, e.name)));
      box.append(ul);
      if (z.entries.length > ZIP_NAMES) box.append(el("div", { class: "lm-hint" }, `…and ${(z.entries.length - ZIP_NAMES).toLocaleString()}${z.truncated ? "+" : ""} more`));
      box.append(browse);
    }).catch((e) => {
      if (destroyed || current !== entry) return;
      status.textContent = `Couldn't read this archive: ${errMsg(e)}`;
      box.append(browse);
    });
  };

  return {
    show(entry) {
      if (destroyed) return;
      if (entry && current && entry.path === current.path && entry.modified === current.modified && entry.size === current.size) return;
      current = entry;
      clear();
      if (!entry) renderEmpty();
      else render(entry);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      current = undefined;
      clear();
      root.remove();
    },
  };
}
