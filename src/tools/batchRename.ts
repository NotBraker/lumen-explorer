// Batch rename window: combinable rules, live preview, apply (journaled) + undo.
import { api, type Entry, type OpResult } from "../api";
import { el, errMsg, toast } from "../ui/common";
import { entryIcon } from "../ui/icons";
import { button, openModal, plural } from "./modal";
import {
  computeRenames, DEFAULT_RULES, orderRenames, sortEntries,
  type CaseMode, type RenameResult, type RenameRules, type SortMode,
} from "./renameRules";

const PREVIEW_ROWS = 1000;

function failureBlock(r: OpResult): HTMLElement | null {
  if (!r.failed.length) return null;
  return el("div", { class: "ai-section ai-warn" },
    el("div", { class: "ai-section-title" }, plural(r.failed.length, "failure")),
    el("ul", { class: "ai-plain-list" }, ...r.failed.slice(0, 300).map((f) =>
      el("li", {}, el("span", { class: "ai-mono" }, f.item), el("span", { class: "ai-dim" }, ` — ${f.error}`)))),
    r.failed.length > 300 ? el("div", { class: "ai-dim" }, `…and ${r.failed.length - 300} more`) : null);
}

export function openBatchRename(entries: Entry[], onChanged: () => void): void {
  if (!entries.length) { toast("Select the items to rename first", "info"); return; }
  let busy = false;
  const rules: RenameRules = { ...DEFAULT_RULES };
  let sort: SortMode = "list";
  let result: RenameResult | null = null;
  let ordered: Entry[] = entries;
  let timer: number | undefined;

  const m = openModal({
    title: "Batch rename", glyph: "✏️", sub: plural(entries.length, "item"), cls: "tl-wide tl-tall",
    canClose: () => !busy,
  });
  m.onClose(() => { clearTimeout(timer); result = null; ordered = []; });

  // ---------- rule controls ----------
  const text = (key: "find" | "replace" | "prefix" | "suffix" | "template", placeholder: string, label: string) => {
    const i = el("input", { class: "tl-input", type: "text", placeholder, "aria-label": label, spellcheck: "false" });
    i.value = rules[key];
    i.addEventListener("input", () => { rules[key] = i.value; schedule(); });
    return i;
  };
  const check = (key: "regex" | "caseSensitive" | "includeExt" | "numbering" | "trim" | "collapse" | "underscores" | "dashes" | "dots", label: string) => {
    const c = el("input", { type: "checkbox", class: "ai-cb" });
    c.checked = rules[key];
    c.addEventListener("change", () => { rules[key] = c.checked; schedule(); });
    return el("label", { class: "tl-check" }, c, label);
  };
  const num = (key: "start" | "step" | "pad", label: string, min: number) => {
    const i = el("input", { class: "tl-input tl-num", type: "number", min, step: 1, "aria-label": label });
    i.value = String(rules[key]);
    i.addEventListener("input", () => {
      const v = parseInt(i.value, 10);
      rules[key] = Number.isFinite(v) ? Math.max(min, Math.min(v, 1_000_000)) : DEFAULT_RULES[key];
      schedule();
    });
    return el("label", { class: "tl-field" }, el("span", {}, label), i);
  };
  const select = <T extends string>(options: [T, string][], value: T, onChange: (v: T) => void, label: string) => {
    const s = el("select", { class: "tl-select", "aria-label": label }, ...options.map(([v, l]) => el("option", { value: v }, l)));
    s.value = value;
    s.addEventListener("change", () => onChange(s.value as T));
    return s;
  };

  const caseSel = select<CaseMode>([["keep", "Keep"], ["lower", "lower case"], ["upper", "UPPER CASE"], ["title", "Title Case"], ["sentence", "Sentence case"]],
    rules.caseMode, (v) => { rules.caseMode = v; schedule(); }, "Change case");
  const sortSel = select<SortMode>([["list", "Current order"], ["name", "Name"], ["modified", "Date modified"], ["size", "Size"]],
    sort, (v) => { sort = v; ordered = sortEntries(entries, sort); schedule(); }, "Numbering order");

  const rule = (title: string, ...children: (Node | string)[]) =>
    el("div", { class: "tl-rule" }, el("div", { class: "tl-rule-title" }, title), el("div", { class: "tl-rule-body" }, ...children));

  const rulesPanel = el("div", { class: "tl-rules" },
    rule("Find & replace",
      text("find", "Find", "Find"), text("replace", "Replace with", "Replace with"),
      el("div", { class: "tl-checks" }, check("regex", "Regex"), check("caseSensitive", "Match case"), check("includeExt", "Include extension"))),
    rule("Change case", caseSel),
    rule("Prefix / suffix", text("prefix", "Prefix", "Prefix"), text("suffix", "Suffix", "Suffix")),
    rule("Numbering",
      check("numbering", "Enable"),
      text("template", "{name} {n}", "Numbering template"),
      el("div", { class: "tl-checks" }, num("start", "Start", -1_000_000), num("step", "Step", -1000), num("pad", "Pad", 0)),
      el("label", { class: "tl-field" }, el("span", {}, "Order"), sortSel),
      el("div", { class: "ai-dim tl-small" }, "Tokens: {name} (original name) {n} {ext} {date} {parent}")),
    rule("Remove characters",
      el("div", { class: "tl-checks" },
        check("trim", "Trim spaces"), check("collapse", "Collapse spaces"),
        check("underscores", "_ → space"), check("dashes", "- → space"), check("dots", ". → space"))),
  );

  const summary = el("div", { class: "ai-chips" });
  const ruleErr = el("div", { class: "ai-inline-err", role: "alert" });
  ruleErr.hidden = true;
  const table = el("div", { class: "tl-rn-table", role: "table", "aria-label": "Rename preview" });
  const previewPanel = el("div", { class: "tl-rn-preview" }, summary, ruleErr, table);
  m.body.classList.add("tl-rn-body");
  m.body.append(el("div", { class: "tl-rn-layout" }, rulesPanel, previewPanel));

  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(recompute, 90);
  }

  function recompute() {
    if (m.closed) return;
    result = computeRenames(ordered, rules);
    const r = result;
    const problem = r.ruleError;
    ruleErr.textContent = problem ?? "";
    ruleErr.hidden = !problem;
    const chip = (n: number, label: string, cls: string) =>
      el("span", { class: `ai-chip ${n ? cls : "ai-chip-zero"}` }, el("b", {}, n.toLocaleString()), ` ${label}`);
    summary.replaceChildren(
      chip(r.changed, "will change", "ai-chip-accent"),
      chip(r.conflicts, r.conflicts === 1 ? "problem" : "problems", "ai-chip-bad"),
      chip(r.rows.length - r.changed, "unchanged", ""));

    const frag = document.createDocumentFragment();
    frag.append(el("div", { class: "tl-rn-row tl-rn-hdr", role: "row" },
      el("span", { role: "columnheader" }, "Current name"), el("span", {}), el("span", { role: "columnheader" }, "New name")));
    // Problems first so they're never hidden past the row cap.
    const rows = r.conflicts ? [...r.rows.filter((x) => x.error), ...r.rows.filter((x) => !x.error)] : r.rows;
    for (const row of rows.slice(0, PREVIEW_ROWS)) {
      const cls = row.error ? " tl-rn-bad" : row.changed ? " tl-rn-changed" : "";
      frag.append(el("div", { class: `tl-rn-row${cls}`, role: "row", title: row.error ?? "" },
        el("span", { class: "tl-rn-old", title: row.oldName }, entryIcon(row.entry), " ", row.oldName),
        el("span", { class: "tl-rn-arrow" }, row.changed ? "→" : ""),
        el("span", { class: "tl-rn-new", title: row.error ? `${row.newName} — ${row.error}` : row.newName },
          row.newName, row.error ? el("span", { class: "tl-rn-err" }, row.error) : null)));
    }
    if (rows.length > PREVIEW_ROWS) frag.append(el("div", { class: "ai-dim tl-rn-more" }, `…and ${(rows.length - PREVIEW_ROWS).toLocaleString()} more`));
    table.replaceChildren(frag);
    renderFoot();
  }

  function renderFoot() {
    if (m.closed) return;
    const r = result;
    const n = r?.changed ?? 0;
    const blocked = !r || !!r.ruleError || r.conflicts > 0 || n === 0;
    const go = button(busy ? "Renaming…" : `Rename ${plural(n, "item")}`, () => void apply(), "lm-btn lm-btn-primary");
    go.disabled = busy || blocked;
    const note = r && r.conflicts ? "Fix the problems in red to continue" : "";
    m.foot.replaceChildren(
      el("span", { class: "ai-dim ai-foot-note" }, note),
      el("span", { class: "ai-spacer" }),
      button("Cancel", () => m.close(), "lm-btn lm-btn-ghost"),
      go);
  }

  async function apply() {
    if (!result || busy) return;
    // Chains (a→b, b→c) are sent in a safe order; swaps/cycles are handled by the backend.
    const order = orderRenames(result.rows) ?? result.rows.filter((r) => r.changed);
    const items = order.map((r) => ({ path: r.entry.path, newName: r.newName }));
    if (!items.length) return;
    busy = true; renderFoot();
    try {
      const res = await api.batchRename(items);
      busy = false;
      toast(`Renamed ${plural(res.done, "item")}${res.failed.length ? ` · ${res.failed.length} failed` : ""}`, res.failed.length ? "error" : "ok");
      onChanged();
      if (!m.closed) showResult("apply", res);
    } catch (e) {
      busy = false;
      toast(`Rename failed: ${errMsg(e)}`, "error");
      renderFoot();
    }
  }

  function showResult(kind: "apply" | "undo", res: OpResult) {
    m.body.classList.remove("tl-rn-body");
    m.body.replaceChildren(
      el("div", { class: "ai-result" },
        el("div", { class: "ai-result-glyph" }, res.failed.length && !res.done ? "⚠" : kind === "apply" ? "✅" : "↩"),
        el("div", { class: "ai-result-title" }, kind === "apply" ? `Renamed ${plural(res.done, "item")}` : `Restored ${plural(res.done, "name")}`),
        el("div", { class: "ai-dim" }, kind === "apply" ? "You can undo this rename now." : res.done ? "Names are back to what they were." : "There was nothing to undo.")),
      failureBlock(res) ?? "");
    m.foot.replaceChildren(
      kind === "apply" ? button("↩ Undo", () => void undo()) : el("span"),
      el("span", { class: "ai-spacer" }),
      button("Close", () => m.close(), "lm-btn lm-btn-primary"));
    m.foot.querySelector<HTMLButtonElement>(".lm-btn-primary")?.focus();
  }

  async function undo() {
    if (busy) return;
    busy = true;
    m.foot.querySelectorAll("button").forEach((b) => (b.disabled = true));
    try {
      const res = await api.undoLast();
      busy = false;
      toast(res.done ? `Restored ${plural(res.done, "name")}` : "Nothing to undo", res.failed.length ? "error" : "ok");
      onChanged();
      if (!m.closed) showResult("undo", res);
    } catch (e) {
      busy = false;
      toast(`Undo failed: ${errMsg(e)}`, "error");
      if (!m.closed) m.foot.querySelectorAll("button").forEach((b) => (b.disabled = false));
    }
  }

  recompute();
  rulesPanel.querySelector<HTMLInputElement>("input")?.focus();
}
