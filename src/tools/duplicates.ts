// Duplicate finder: scan -> grouped results -> pick copies -> Recycle Bin.
import { api, type DuplicateGroup, type DuplicateReport, type Entry } from "../api";
import { el, errMsg, formatDate, formatSize, toast } from "../ui/common";
import { entryIcon } from "../ui/icons";
import { button, openModal, parentOf, plural, relPath } from "./modal";
import { rootName } from "../ai/prompt";

const OPEN_GROUPS = 50;
const SIZES: [number, string][] = [[1, "Any size"], [1024, "≥ 1 KB"], [100 * 1024, "≥ 100 KB"], [1024 * 1024, "≥ 1 MB"], [10 * 1024 * 1024, "≥ 10 MB"]];
const MIN_KEY = "lumen.dupes.minSize";

interface Group {
  size: number;
  entries: Entry[];
  /** <details> element once rendered, used for badge/checkbox sync. */
  node: HTMLDetailsElement | null;
}

export function openDuplicates(root: string, onChanged: () => void): void {
  let busy = false;
  let scanToken = 0;
  let groups: Group[] = [];
  let report: DuplicateReport | null = null;
  const selected = new Set<string>();
  let confirming = false;

  const m = openModal({
    title: "Duplicate finder", glyph: "🧬", sub: rootName(root), cls: "tl-wide",
    onEscape: () => { if (confirming) { confirming = false; renderFoot(); return true; } return false; },
  });
  m.onClose(() => { scanToken++; groups = []; report = null; selected.clear(); });

  let minSize = 1024;
  try { const v = Number(localStorage.getItem(MIN_KEY)); if (SIZES.some(([s]) => s === v)) minSize = v; } catch { /* ignore */ }

  // ---------- start ----------
  function renderStart() {
    confirming = false;
    const sel = el("select", { class: "tl-select", "aria-label": "Minimum file size" },
      ...SIZES.map(([v, l]) => el("option", { value: String(v) }, l)));
    sel.value = String(minSize);
    sel.addEventListener("change", () => {
      minSize = Number(sel.value);
      try { localStorage.setItem(MIN_KEY, String(minSize)); } catch { /* ignore */ }
    });
    m.body.replaceChildren(
      el("div", { class: "tl-start" },
        el("div", { class: "tl-start-glyph" }, "🧬"),
        el("p", { class: "ai-lead" }, `Finds files with identical content anywhere inside “${rootName(root)}” (including subfolders). Nothing is deleted until you confirm.`),
        el("label", { class: "tl-field" }, el("span", {}, "Minimum file size"), sel)));
    m.foot.replaceChildren(el("span", { class: "ai-spacer" }),
      button("Cancel", () => m.close(), "lm-btn lm-btn-ghost"),
      button("Scan", () => void scan(), "lm-btn lm-btn-primary"));
    m.foot.querySelector<HTMLButtonElement>(".lm-btn-primary")?.focus();
  }

  async function scan() {
    const token = ++scanToken;
    busy = true;
    m.body.replaceChildren(el("div", { class: "tl-start" },
      el("div", { class: "ai-dim" }, `Scanning “${rootName(root)}” for duplicates…`),
      el("div", { class: "tl-progress", role: "progressbar", "aria-label": "Scanning" }, el("div", { class: "tl-progress-bar" })),
      el("div", { class: "ai-dim tl-small" }, "Large folders can take a while. Files are compared by size first, then by content hash.")));
    m.foot.replaceChildren(el("span", { class: "ai-spacer" }), button("Cancel", () => m.close(), "lm-btn"));
    try {
      const res = await api.findDuplicates(root, minSize);
      if (m.closed || token !== scanToken) return;
      busy = false;
      report = res;
      groups = res.groups
        .filter((g: DuplicateGroup) => g.entries.length > 1)
        .map((g) => ({ size: g.size, entries: g.entries, node: null as HTMLDetailsElement | null }))
        .sort((a, b) => b.size * (b.entries.length - 1) - a.size * (a.entries.length - 1));
      selected.clear();
      renderResults();
    } catch (e) {
      if (m.closed || token !== scanToken) return;
      busy = false;
      m.body.replaceChildren(el("div", { class: "ai-inline-err" }, `Scan failed: ${errMsg(e)}`));
      m.foot.replaceChildren(el("span", { class: "ai-spacer" }), button("Back", renderStart), button("Close", () => m.close(), "lm-btn lm-btn-primary"));
    }
  }

  // ---------- results ----------
  const groupAllSelected = (g: Group) => g.entries.every((e) => selected.has(e.path));
  const blockedGroups = () => groups.filter(groupAllSelected).length;
  const selectedBytes = () => {
    let b = 0;
    for (const g of groups) if (!groupAllSelected(g)) for (const e of g.entries) if (selected.has(e.path)) b += g.size;
    return b;
  };
  const selectedCount = () => {
    let n = 0;
    for (const g of groups) if (!groupAllSelected(g)) for (const e of g.entries) if (selected.has(e.path)) n++;
    return n;
  };

  function syncGroup(g: Group) {
    const node = g.node;
    if (!node) return;
    const all = groupAllSelected(g);
    node.classList.toggle("tl-dup-blocked", all);
    const badge = node.querySelector<HTMLElement>(".tl-dup-warn");
    if (badge) badge.hidden = !all;
    const cnt = node.querySelector<HTMLElement>(".tl-dup-selcount");
    if (cnt) {
      const n = g.entries.filter((e) => selected.has(e.path)).length;
      cnt.textContent = n ? `${n} selected` : "";
    }
    node.querySelectorAll<HTMLInputElement>("input[data-path]").forEach((cb) => { cb.checked = selected.has(cb.dataset.path!); });
  }

  function fileRow(e: Entry): HTMLElement {
    const cb = el("input", { type: "checkbox", class: "ai-cb", "data-path": e.path, "aria-label": `Select ${e.name}` });
    cb.checked = selected.has(e.path);
    const folder = relPath(root, parentOf(e.path)) || "(root)";
    const act = (glyph: string, title: string, fn: () => Promise<void>) => {
      const b = el("button", { class: "lm-vbtn tl-icon-btn", type: "button", title, "aria-label": title }, glyph);
      b.addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); fn().catch((err) => toast(errMsg(err), "error")); });
      return b;
    };
    return el("label", { class: "tl-dup-row" },
      cb,
      el("span", { class: "tl-dup-ico" }, entryIcon(e)),
      el("span", { class: "tl-dup-name", title: e.name }, e.name),
      el("span", { class: "tl-dup-folder", title: e.path }, folder),
      el("span", { class: "tl-dup-date" }, formatDate(e.modified)),
      act("📂", "Show in folder", () => api.reveal(e.path)),
      act("↗", "Open", () => api.openExternal(e.path)));
  }

  function groupNode(g: Group, open: boolean): HTMLDetailsElement {
    const rows = el("div", { class: "ai-group-rows" });
    let filled = false;
    const fill = () => {
      if (filled) return;
      filled = true;
      const f = document.createDocumentFragment();
      for (const e of g.entries) f.append(fileRow(e));
      rows.append(f);
    };
    const first = g.entries[0];
    const warn = el("span", { class: "ai-badge ai-badge-warn tl-dup-warn", title: "Every copy is selected — keep at least one. This group won't be deleted." }, "all copies selected");
    warn.hidden = true;
    const det = el("details", { class: "ai-group" },
      el("summary", { class: "ai-group-head" },
        el("span", { class: "ai-group-glyph" }, entryIcon(first)),
        el("span", { class: "ai-group-path", title: first.name }, first.name),
        el("span", { class: "ai-dim" }, `${formatSize(g.size)} × ${g.entries.length}`),
        warn,
        el("span", { class: "ai-group-count" }, el("span", { class: "tl-dup-selcount" }), ` · ${formatSize(g.size * (g.entries.length - 1))} wasted`)),
      rows);
    det.open = open;
    if (open) fill();
    det.addEventListener("toggle", () => { if (det.open) fill(); });
    g.node = det;
    syncGroup(g);
    return det;
  }

  function autoSelect(mode: "newest" | "oldest" | "shortest" | "clear") {
    selected.clear();
    if (mode !== "clear") {
      for (const g of groups) {
        let keep = g.entries[0];
        for (const e of g.entries) {
          if (mode === "newest" ? e.modified > keep.modified
            : mode === "oldest" ? e.modified < keep.modified
            : e.path.length < keep.path.length) keep = e;
        }
        for (const e of g.entries) if (e !== keep) selected.add(e.path);
      }
    }
    for (const g of groups) syncGroup(g);
    renderFoot();
  }

  function renderResults() {
    confirming = false;
    const r = report!;
    if (!groups.length) {
      m.body.replaceChildren(el("div", { class: "ai-result" },
        el("div", { class: "ai-result-glyph" }, "✨"),
        el("div", { class: "ai-result-title" }, "No duplicates found"),
        el("div", { class: "ai-dim" }, `${plural(r.scanned, "file")} checked${r.truncated ? " (scan stopped early — folder too large)" : ""}.`)));
      m.foot.replaceChildren(button("Scan again", renderStart), el("span", { class: "ai-spacer" }), button("Close", () => m.close(), "lm-btn lm-btn-primary"));
      return;
    }
    const dupFiles = groups.reduce((n, g) => n + g.entries.length - 1, 0);
    const wasted = groups.reduce((n, g) => n + g.size * (g.entries.length - 1), 0);
    const chip = (v: string, label: string, cls = "") => el("span", { class: `ai-chip ${cls}` }, el("b", {}, v), ` ${label}`);
    const menu = el("select", { class: "tl-select", "aria-label": "Auto-select" },
      el("option", { value: "" }, "Auto-select…"),
      el("option", { value: "newest" }, "Keep newest"),
      el("option", { value: "oldest" }, "Keep oldest"),
      el("option", { value: "shortest" }, "Keep shortest path"),
      el("option", { value: "clear" }, "Clear selection"));
    menu.addEventListener("change", () => {
      const v = menu.value as "newest" | "oldest" | "shortest" | "clear" | "";
      menu.value = "";
      if (v) autoSelect(v);
    });

    const list = el("div", { class: "ai-groups" });
    const frag = document.createDocumentFragment();
    groups.forEach((g, i) => frag.append(groupNode(g, i < OPEN_GROUPS)));
    list.append(frag);
    list.addEventListener("change", (e) => {
      const t = e.target as HTMLInputElement;
      const p = t.dataset.path;
      if (!p) return;
      if (t.checked) selected.add(p); else selected.delete(p);
      const g = groups.find((x) => x.node && x.node.contains(t));
      if (g) syncGroup(g);
      renderFoot();
    });

    m.body.replaceChildren(
      el("div", { class: "tl-toolbar" },
        el("div", { class: "ai-chips" },
          chip(groups.length.toLocaleString(), groups.length === 1 ? "group" : "groups", "ai-chip-accent"),
          chip(dupFiles.toLocaleString(), "duplicate files"),
          chip(formatSize(wasted), "wasted", "ai-chip-warn"),
          chip(r.scanned.toLocaleString(), "scanned")),
        el("span", { class: "ai-spacer" }),
        menu),
      r.truncated ? el("div", { class: "ai-inline-warn" }, "The scan stopped early (too many files) — results are incomplete.") : "",
      groups.length > OPEN_GROUPS ? el("div", { class: "ai-dim tl-small" }, `Showing the ${OPEN_GROUPS} biggest groups expanded; click a group to expand it.`) : "",
      list);
    renderFoot();
  }

  function renderFoot() {
    if (m.closed || !report || !groups.length) return;
    const n = selectedCount();
    const bytes = selectedBytes();
    const blocked = blockedGroups();
    if (confirming) {
      const keep = button("Cancel", () => { confirming = false; renderFoot(); });
      m.foot.replaceChildren(
        el("span", { class: "ai-confirm-text" }, `Move ${plural(n, "file")} (${formatSize(bytes)}) to the Recycle Bin?`),
        el("span", { class: "ai-spacer" }),
        keep,
        button("Move to Recycle Bin", () => void trash(), "lm-btn ai-btn-danger"));
      keep.focus();
      return;
    }
    const go = button(busy ? "Deleting…" : `Move ${n.toLocaleString()} selected to Recycle Bin (${formatSize(bytes)} freed)`,
      () => { confirming = true; renderFoot(); }, "lm-btn ai-btn-danger");
    go.disabled = busy || n === 0;
    m.foot.replaceChildren(
      button("Scan again", renderStart),
      el("span", { class: "ai-dim ai-foot-note" }, blocked ? `⚠ ${plural(blocked, "group")} with every copy selected will be skipped` : ""),
      el("span", { class: "ai-spacer" }),
      go);
  }

  async function trash() {
    if (busy) return;
    const paths: string[] = [];
    for (const g of groups) if (!groupAllSelected(g)) for (const e of g.entries) if (selected.has(e.path)) paths.push(e.path);
    if (!paths.length) return;
    busy = true; confirming = false; renderFoot();
    try {
      const res = await api.deleteToTrash(paths);
      busy = false;
      // Failures are matched by path; only when the backend reports bare names, fall back to names.
      const failed = new Set(res.failed.map((f) => f.item.toLowerCase()));
      const byPath = res.failed.some((f) => /[\\/]/.test(f.item));
      const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1).toLowerCase();
      const gone = new Set(paths.filter((p) => !failed.has(byPath ? p.toLowerCase() : baseName(p))));
      toast(`Moved ${plural(gone.size, "file")} to the Recycle Bin${res.failed.length ? ` · ${res.failed.length} failed` : ""}`, res.failed.length ? "error" : "ok");
      if (res.failed.length) console.warn("deleteToTrash failures", res.failed);
      onChanged();
      if (m.closed) return;
      for (const p of gone) selected.delete(p);
      groups = groups
        .map((g) => ({ size: g.size, entries: g.entries.filter((e) => !gone.has(e.path)), node: null as HTMLDetailsElement | null }))
        .filter((g) => g.entries.length > 1);
      renderResults();
    } catch (e) {
      busy = false;
      toast(`Delete failed: ${errMsg(e)}`, "error");
      renderFoot();
    }
  }

  renderStart();
}
