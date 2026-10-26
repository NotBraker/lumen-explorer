// Read-only zip contents viewer: collapsible tree, sizes, ratio, filter.
import { api, type Entry, type ZipListing } from "../api";
import { el, errMsg, formatDate, formatSize, toast } from "../ui/common";
import { iconEl, iconId } from "../ui/icons";
import { button, openModal, plural, spinner } from "./modal";

/** Zip (DOS) times are local wall-clock times; the backend reports them as if UTC. */
const zipLocal = (ms: number) => (ms ? ms + new Date(ms).getTimezoneOffset() * 60_000 : 0);

interface ZNode {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  csize: number;
  modified: number;
  files: number;
  children: Map<string, ZNode> | null;
  open: boolean;
}

const MAX_ROWS = 3000;

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

function ratio(size: number, csize: number): string {
  if (size <= 0) return "";
  const saved = 1 - csize / size;
  return `${Math.round(Math.max(-1, saved) * 100)}%`;
}

/** Build a folder tree from "/"-separated names, creating implicit folders. */
export function buildZipTree(listing: ZipListing): ZNode {
  const root: ZNode = { name: "", path: "", isDir: true, size: 0, csize: 0, modified: 0, files: 0, children: new Map(), open: true };
  for (const z of listing.entries) {
    const parts = z.name.replace(/\\/g, "/").split("/").filter(Boolean);
    if (!parts.length) continue;
    const dirEntry = z.isDir || z.name.endsWith("/");
    let cur = root;
    const chain: ZNode[] = [root];
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      const isDir = !last || dirEntry;
      let next = cur.children!.get(parts[i]);
      if (!next) {
        next = {
          name: parts[i], path: parts.slice(0, i + 1).join("/"), isDir, size: 0, csize: 0, modified: 0, files: 0,
          children: isDir ? new Map() : null, open: false,
        };
        cur.children!.set(parts[i], next);
      } else if (isDir && !next.children) {
        next.isDir = true; next.children = new Map();
      }
      cur = next;
      if (!last) chain.push(cur);
    }
    if (dirEntry) { if (z.modified) cur.modified = z.modified; continue; }
    cur.size = z.size; cur.csize = z.compressedSize; cur.modified = z.modified;
    for (const c of chain) { c.size += z.size; c.csize += z.compressedSize; c.files++; if (z.modified > c.modified && c !== root) c.modified = Math.max(c.modified, z.modified); }
  }
  return root;
}

const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
function sortedChildren(n: ZNode): ZNode[] {
  return Array.from(n.children?.values() ?? []).sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : coll.compare(a.name, b.name)));
}

export function openZipViewer(entry: Entry): void {
  const m = openModal({ title: entry.name, glyph: "🗜️", sub: formatSize(entry.size), cls: "tl-wide" });
  let tree: ZNode | null = null;
  let filter = "";
  let timer: number | undefined;
  m.onClose(() => { clearTimeout(timer); tree = null; });

  const filterBox = el("input", { class: "tl-input tl-filter", type: "search", placeholder: "Filter by name…", "aria-label": "Filter", spellcheck: "false" });
  filterBox.addEventListener("input", () => { clearTimeout(timer); timer = window.setTimeout(() => { filter = filterBox.value.trim().toLowerCase(); renderRows(); }, 120); });
  const totals = el("div", { class: "ai-chips" });
  const rowsHost = el("div", { class: "tl-zip-rows", role: "treegrid", "aria-label": "Archive contents" });
  const header = el("div", { class: "tl-zip-row tl-zip-hdr" },
    el("span", {}, "Name"), el("span", { class: "tl-num-col" }, "Size"), el("span", { class: "tl-num-col" }, "Packed"),
    el("span", { class: "tl-num-col" }, "Saved"), el("span", {}, "Modified"));

  function row(n: ZNode, depth: number, label = n.name): HTMLElement {
    const twisty = el("span", { class: "tl-zip-twisty" }, n.isDir ? (n.open ? "▾" : "▸") : "");
    const r = el("div", { class: `tl-zip-row${n.isDir ? " tl-zip-dir" : ""}`, role: "row", title: n.path, "data-path": n.path },
      el("span", { class: "tl-zip-name", style: `padding-left:${depth * 16}px` },
        twisty, iconEl(iconId(extOf(n.name), n.isDir, n.name)), " ", label,
        n.isDir ? el("span", { class: "ai-dim" }, `  ${n.files.toLocaleString()}`) : null),
      el("span", { class: "tl-num-col" }, formatSize(n.size)),
      el("span", { class: "tl-num-col" }, formatSize(n.csize)),
      el("span", { class: "tl-num-col" }, ratio(n.size, n.csize)),
      el("span", { class: "tl-zip-date" }, formatDate(zipLocal(n.modified))));
    if (n.isDir) {
      r.tabIndex = 0;
      r.setAttribute("aria-expanded", String(n.open));
      const toggle = () => { n.open = !n.open; renderRows(); };
      r.addEventListener("click", toggle);
      r.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); rowsHost.querySelector<HTMLElement>(`[data-path="${CSS.escape(n.path)}"]`)?.focus(); }
      });
    }
    return r;
  }

  function renderRows() {
    if (!tree || m.closed) return;
    const frag = document.createDocumentFragment();
    let count = 0;
    if (filter) {
      const walk = (n: ZNode) => {
        for (const c of sortedChildren(n)) {
          if (count >= MAX_ROWS) return;
          if (!c.isDir && c.path.toLowerCase().includes(filter)) { frag.append(row(c, 0, c.path)); count++; }
          if (c.isDir) walk(c);
        }
      };
      walk(tree);
      if (!count) frag.append(el("div", { class: "ai-dim tl-zip-empty" }, "No matching files."));
    } else {
      const walk = (n: ZNode, depth: number) => {
        for (const c of sortedChildren(n)) {
          if (count >= MAX_ROWS) return;
          frag.append(row(c, depth)); count++;
          if (c.isDir && c.open) walk(c, depth + 1);
        }
      };
      walk(tree, 0);
      if (!count) frag.append(el("div", { class: "ai-dim tl-zip-empty" }, "This archive is empty."));
    }
    if (count >= MAX_ROWS) frag.append(el("div", { class: "ai-dim tl-zip-empty" }, `Showing the first ${MAX_ROWS.toLocaleString()} rows — use the filter to narrow down.`));
    rowsHost.replaceChildren(frag);
    m.refocus();
  }

  m.body.replaceChildren(spinner("Reading archive…"));
  m.foot.replaceChildren(
    el("span", { class: "ai-dim ai-foot-note" }, "Read-only view"),
    el("span", { class: "ai-spacer" }),
    button("↗ Open with default app", () => { api.openExternal(entry.path).catch((e) => toast(errMsg(e), "error")); }),
    button("Close", () => m.close(), "lm-btn lm-btn-primary"));

  api.listZip(entry.path).then((res) => {
    if (m.closed) return;
    tree = buildZipTree(res);
    // Auto-expand a single top-level folder.
    const top = sortedChildren(tree);
    if (top.length === 1 && top[0].isDir) top[0].open = true;
    const csize = tree.csize;
    const chip = (v: string, label: string, cls = "") => el("span", { class: `ai-chip ${cls}` }, el("b", {}, v), ` ${label}`);
    totals.replaceChildren(
      chip(tree.files.toLocaleString(), tree.files === 1 ? "file" : "files", "ai-chip-accent"),
      chip(formatSize(res.totalSize || tree.size), "uncompressed"),
      chip(formatSize(csize), "packed"),
      chip(ratio(tree.size, csize) || "0%", "saved", "ai-chip-ok"));
    m.body.classList.add("tl-zip-body");
    m.body.replaceChildren(
      el("div", { class: "tl-toolbar" }, totals, el("span", { class: "ai-spacer" }), filterBox),
      res.truncated ? el("div", { class: "ai-inline-warn" }, `This archive has more entries than shown (listing stopped at ${plural(res.entries.length, "entry", "entries")}).`) : "",
      el("div", { class: "tl-zip-table" }, header, rowsHost));
    renderRows();
  }).catch((e) => {
    if (m.closed) return;
    m.body.replaceChildren(el("div", { class: "ai-inline-err" }, `Couldn't read this archive: ${errMsg(e)}`));
  });
}
