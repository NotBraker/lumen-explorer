// AI Sort modal: copy prompt -> paste the AI's JSON -> review -> apply (with undo).
import "../media/media.css";
import "./organizer.css";
import { api, type Entry, type FolderTree, type OpResult, type PlanPreview, type PlannedMove } from "../api";
import { entryIcon, iconEl } from "../ui/icons";
import { copyText, el, errMsg, toast } from "../ui/common";
import { buildPrompt, rootName, PROMPT_CHAR_LIMIT, type BuiltPrompt } from "./prompt";

export interface OrganizerContext {
  /** Absolute path of the folder currently shown. */
  root: string;
  /** Selected items in that folder (direct children of root). */
  selected: Entry[];
  /** Called after moves were applied or undone so the shell can refresh. */
  onChanged: () => void;
}

type Step = 1 | 2 | 3 | 4;

const OPEN_GROUPS = 20;
const LAST_HINT_KEY = "lumen.ai.lastHint";
const PRESETS_KEY = "lumen.ai.hintPresets";
const MAX_PRESETS = 20;

function loadLastHint(): string {
  try { return localStorage.getItem(LAST_HINT_KEY) ?? ""; } catch { return ""; }
}
function saveLastHint(v: string): void {
  try { localStorage.setItem(LAST_HINT_KEY, v.slice(0, 4000)); } catch { /* storage unavailable */ }
}
function loadPresets(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PRESETS_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, MAX_PRESETS) : [];
  } catch { return []; }
}
function savePresets(list: string[]): void {
  try { localStorage.setItem(PRESETS_KEY, JSON.stringify(list.slice(0, MAX_PRESETS))); } catch { /* storage unavailable */ }
}
const OPEN_ROWS_BUDGET = 1500;

let activeClose: (() => void) | null = null;

function plural(n: number, one: string, many = one + "s"): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function failureList(r: OpResult): HTMLElement | null {
  if (!r.failed.length) return null;
  return el("div", { class: "ai-section ai-warn" },
    el("div", { class: "ai-section-title" }, `${plural(r.failed.length, "failure")}`),
    el("ul", { class: "ai-plain-list" }, ...r.failed.slice(0, 500).map((f) =>
      el("li", {}, el("span", { class: "ai-mono" }, f.item), el("span", { class: "ai-dim" }, ` — ${f.error}`)))),
    r.failed.length > 500 ? el("div", { class: "ai-dim" }, `…and ${r.failed.length - 500} more`) : null);
}

/** Opens the AI Sort modal (copy prompt -> paste JSON -> preview -> apply). */
export function openOrganizer(ctx: OrganizerContext): void {
  activeClose?.();
  const { root, selected, onChanged } = ctx;
  const byName = new Map(selected.map((e) => [e.name, e]));
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  let step: Step = 1;
  let closed = false;
  let busy = false;
  let tree: FolderTree | null = null;
  let treeError: string | null = null;
  let built: BuiltPrompt | null = null;
  let hint = loadLastHint();
  let raw = "";
  let plan: PlanPreview | null = null;
  let checked: Uint8Array = new Uint8Array(0);
  let applied = false;
  let confirming = false;

  // ---------- shell ----------
  const stepEls = ([["1", "Prompt"], ["2", "Answer"], ["3", "Review"]] as const).map(([n, label]) =>
    el("li", { class: "ai-step" }, el("span", { class: "ai-step-n" }, n), label));
  const closeBtn = el("button", { class: "lm-vbtn ai-x", type: "button", title: "Close (Esc)", "aria-label": "Close" }, "✕");
  closeBtn.addEventListener("click", () => requestClose());
  const header = el("div", { class: "ai-head" },
    el("div", { class: "ai-title" }, el("span", { class: "ai-title-glyph" }, "✨"), "AI Sort",
      el("span", { class: "ai-sub" }, `${plural(selected.length, "item")} in ${rootName(root)}`)),
    el("ol", { class: "ai-steps" }, ...stepEls),
    closeBtn);
  const body = el("div", { class: "ai-body" });
  const foot = el("div", { class: "ai-foot" });
  const modal = el("div", { class: "ai-modal", role: "dialog", "aria-modal": "true", "aria-label": "AI Sort", tabindex: "-1" }, header, body, foot);
  const overlay = el("div", { class: "ai-overlay" }, modal);

  let downOnBackdrop = false;
  overlay.addEventListener("mousedown", (e) => { downOnBackdrop = e.target === overlay; });
  overlay.addEventListener("click", (e) => { if (downOnBackdrop && e.target === overlay) requestClose(); downOnBackdrop = false; });

  overlay.addEventListener("keydown", (e) => {
    e.stopPropagation(); // keep keys away from the file list underneath
    if (e.key === "Escape") { e.preventDefault(); if (confirming) { confirming = false; renderFoot(); } else requestClose(); return; }
    if (e.key === "Tab") trapTab(e);
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      const primary = foot.querySelector<HTMLButtonElement>(".lm-btn-primary:not(:disabled)");
      if (primary) { e.preventDefault(); primary.click(); }
    }
  });
  // Also swallow keyups so global shortcuts bound on keyup don't fire.
  overlay.addEventListener("keyup", (e) => e.stopPropagation());

  function trapTab(e: KeyboardEvent) {
    const f = Array.from(modal.querySelectorAll<HTMLElement>(
      "button:not([disabled]), textarea, input:not([disabled]), summary, [tabindex]:not([tabindex='-1'])"))
      .filter((n) => n.offsetParent !== null);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey && (i <= 0)) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && (i === -1 || i === f.length - 1)) { e.preventDefault(); f[0].focus(); }
  }

  function requestClose() {
    if (busy) return;
    if (plan && !applied && step === 3 && !confirming) { confirming = true; renderFoot(); return; }
    close();
  }

  function close() {
    if (closed) return;
    closed = true;
    overlay.remove();
    overlay.replaceChildren();
    clearTimeout(hintTimer);
    if (hint !== loadLastHint()) saveLastHint(hint);
    plan = null; built = null; tree = null; checked = new Uint8Array(0);
    if (activeClose === close) activeClose = null;
    if (prevFocus && prevFocus.isConnected) prevFocus.focus();
  }
  activeClose = close;

  function button(label: string, onClick: () => void, cls = "lm-btn"): HTMLButtonElement {
    const b = el("button", { class: cls, type: "button" }, label);
    b.addEventListener("click", onClick);
    return b;
  }

  function setStep(s: Step) {
    step = s;
    confirming = false;
    stepEls.forEach((li, i) => {
      li.classList.toggle("ai-step-on", i + 1 === Math.min(s, 3));
      li.classList.toggle("ai-step-done", i + 1 < s);
    });
    body.scrollTop = 0;
    render();
  }

  function render() {
    body.replaceChildren();
    if (step === 1) renderPrompt();
    else if (step === 2) renderAnswer();
    else if (step === 3) renderReview();
    renderFoot();
  }

  // ---------- step 1: prompt ----------
  const promptArea = el("textarea", { class: "ai-textarea ai-prompt", readonly: true, spellcheck: "false", "aria-label": "Prompt" });
  const stats = el("div", { class: "ai-stats" });
  const promptWarn = el("div", { class: "ai-inline-warn" });
  const hintArea = el("textarea", {
    class: "ai-textarea ai-hint", rows: 2, spellcheck: "true", "aria-label": "Instructions for the AI",
    placeholder: "Optional instructions, e.g. put all school stuff in School/, group Java by project",
  });
  let hintTimer: number | undefined;
  hintArea.addEventListener("input", () => {
    hint = hintArea.value;
    clearTimeout(hintTimer);
    hintTimer = window.setTimeout(() => { saveLastHint(hint); rebuildPrompt(); renderPresets(); }, 200);
  });

  // Saved instruction presets (localStorage).
  const presetsRow = el("div", { class: "ai-presets" });
  function setHint(v: string) {
    hint = v;
    hintArea.value = v;
    saveLastHint(v);
    rebuildPrompt();
    renderPresets();
  }
  function renderPresets() {
    if (closed) return;
    const presets = loadPresets();
    const cur = hint.trim();
    const save = el("button", { class: "ai-preset ai-preset-save", type: "button", title: "Save the current instructions for later" }, "＋ Save current");
    save.disabled = !cur || presets.includes(cur);
    save.addEventListener("click", () => {
      const list = loadPresets().filter((p) => p !== cur);
      list.unshift(cur);
      savePresets(list);
      renderPresets();
      toast("Instructions saved", "ok");
    });
    presetsRow.replaceChildren(
      el("span", { class: "ai-dim ai-presets-label" }, presets.length ? "Saved:" : "No saved instructions yet"),
      ...presets.map((p) => {
        const use = el("button", { class: `ai-preset${p === cur ? " ai-preset-on" : ""}`, type: "button", title: p }, p.length > 48 ? p.slice(0, 47) + "…" : p);
        use.addEventListener("click", () => { setHint(p); hintArea.focus(); });
        const del = el("button", { class: "ai-preset-del", type: "button", title: "Delete this saved instruction", "aria-label": `Delete saved instruction: ${p}` }, "×");
        del.addEventListener("click", () => { savePresets(loadPresets().filter((x) => x !== p)); renderPresets(); });
        return el("span", { class: "ai-preset-wrap" }, use, del);
      }),
      save);
  }

  function rebuildPrompt() {
    if (!tree && !treeError) return;
    built = buildPrompt({ root, tree: tree ?? { root, folders: [], truncated: false }, selected, hint });
    promptArea.value = built.text;
    const kChars = Math.round(built.text.length / 100) / 10;
    stats.replaceChildren(
      el("span", { class: "ai-chip" }, plural(built.fileCount, "item")),
      el("span", { class: "ai-chip" }, plural(built.folderCount, "folder")),
      el("span", { class: `ai-chip${built.text.length > PROMPT_CHAR_LIMIT ? " ai-chip-bad" : ""}` }, `~${kChars}k chars`),
    );
    const warns = [treeError ? `Couldn't read the folder tree (${treeError}); the prompt has no folder list.` : null, built.warning].filter(Boolean);
    promptWarn.textContent = warns.join(" ");
    promptWarn.hidden = warns.length === 0;
    renderFoot();
  }

  function renderPrompt() {
    if (!tree && !treeError) {
      body.append(el("div", { class: "ai-loading" }, el("span", { class: "ai-spinner" }), "Reading folder structure…"));
      return;
    }
    hintArea.value = hint;
    renderPresets();
    const copyBtn = button("📋 Copy prompt", async () => {
      if (!built) return;
      try {
        await copyText(built.text);
        toast("Prompt copied — paste it into ChatGPT, Claude, Gemini…", "ok");
        copyBtn.textContent = "✓ Copied";
        setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = "📋 Copy prompt"; }, 1800);
      } catch (e) { toast(`Copy failed: ${errMsg(e)}`, "error"); }
    }, "lm-btn lm-btn-primary lm-btn-lg");
    body.append(
      el("p", { class: "ai-lead" }, "Copy this prompt into any AI chatbot. It lists the selected items and the folder structure — never the full path or file contents."),
      el("label", { class: "ai-label" }, "Your instructions (optional)"),
      hintArea,
      presetsRow,
      el("div", { class: "ai-prompt-head" }, el("label", { class: "ai-label" }, "Prompt"), stats),
      promptWarn,
      promptArea,
      el("div", { class: "ai-copy-row" }, copyBtn),
    );
  }

  // ---------- step 2: answer ----------
  const answerArea = el("textarea", {
    class: "ai-textarea ai-answer", spellcheck: "false", "aria-label": "AI reply",
    placeholder: "Paste the AI's JSON reply here — code fences are fine",
  });
  answerArea.addEventListener("input", () => { raw = answerArea.value; answerErr.hidden = true; renderFoot(); });
  const answerErr = el("div", { class: "ai-inline-err", role: "alert" });
  answerErr.hidden = true;

  function renderAnswer() {
    answerArea.value = raw;
    const pasteBtn = button("📥 Paste from clipboard", async () => {
      try {
        const t = await navigator.clipboard.readText();
        if (!t) throw new Error("empty");
        raw = t; answerArea.value = t; answerErr.hidden = true; renderFoot();
      } catch {
        toast("Clipboard access isn't available — click the box and press Ctrl+V.", "info");
      }
      answerArea.focus();
    });
    body.append(
      el("p", { class: "ai-lead" }, "Paste the AI's reply below. Only the JSON matters; extra text or ``` fences are ignored."),
      el("div", { class: "ai-row" }, pasteBtn, el("span", { class: "ai-dim" }, "or press Ctrl+V in the box · Ctrl+Enter to preview")),
      answerErr,
      answerArea,
    );
    queueMicrotask(() => answerArea.focus());
  }

  async function runPreview() {
    if (busy || !raw.trim()) return;
    busy = true; renderFoot();
    try {
      const res = await api.validatePlan(root, selected.map((e) => e.name), raw);
      if (closed) return;
      plan = res;
      checked = new Uint8Array(res.moves.length).fill(1);
      applied = false;
      busy = false;
      setStep(3);
    } catch (e) {
      if (closed) return;
      busy = false;
      answerErr.textContent = `Couldn't read that answer: ${errMsg(e)}`;
      answerErr.hidden = false;
      renderFoot();
    }
  }

  // ---------- step 3: review ----------
  const countChecked = () => { let n = 0; for (let i = 0; i < checked.length; i++) n += checked[i]; return n; };

  function moveRow(m: PlannedMove, i: number): HTMLElement {
    const cb = el("input", { type: "checkbox", class: "ai-cb", "data-i": i, "aria-label": `Move ${m.file}` });
    cb.checked = checked[i] === 1;
    const entry = byName.get(m.file);
    const glyph = entry ? entryIcon(entry) : iconEl("i-file");
    const renamed = m.finalName !== m.file;
    const numbered = m.finalName !== (m.rename ?? m.file);
    return el("label", { class: "ai-move" },
      cb,
      el("span", { class: "ai-move-glyph" }, glyph),
      el("span", { class: "ai-move-name", title: m.file }, m.file),
      renamed ? el("span", { class: "ai-move-arrow" }, "→") : null,
      renamed ? el("span", { class: "ai-move-name ai-move-final", title: m.finalName }, m.finalName) : null,
      m.rename ? el("span", { class: "ai-badge ai-badge-rename", title: "The AI suggested a clearer name" }, "renamed") : null,
      numbered ? el("span", { class: "ai-badge ai-badge-warn", title: "That name is already taken there, so a number was added" }, "name taken") : null,
      m.reason ? el("span", { class: "ai-move-reason", title: m.reason }, m.reason) : null,
    );
  }

  function renderReview() {
    if (!plan) return;
    const p = plan;
    const groups = new Map<string, number[]>();
    p.moves.forEach((m, i) => {
      const g = groups.get(m.to);
      if (g) g.push(i); else groups.set(m.to, [i]);
    });
    const keys = Array.from(groups.keys()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    const newFolders = keys.filter((k) => p.moves[groups.get(k)![0]].newFolder).length;
    const renamed = p.moves.filter((m) => m.rename).length;

    const chip = (n: number, label: string, cls = "") => el("span", { class: `ai-chip ${n ? cls : "ai-chip-zero"}` }, el("b", {}, n.toLocaleString()), ` ${label}`);
    body.append(el("div", { class: "ai-chips" },
      chip(p.moves.length, p.moves.length === 1 ? "move" : "moves", "ai-chip-accent"),
      chip(newFolders, newFolders === 1 ? "new folder" : "new folders", "ai-chip-ok"),
      chip(renamed, "renamed", "ai-chip-warn"),
      chip(p.rejected.length, "rejected", "ai-chip-bad"),
      chip(p.unassigned.length, "unassigned", "ai-chip-warn"),
      chip(p.unchanged.length, "unchanged"),
    ));

    if (!p.moves.length) {
      body.append(el("div", { class: "ai-empty" }, "Nothing to move. The AI's answer leaves every item where it is (or was rejected)."));
    }

    const list = el("div", { class: "ai-groups" });
    const groupCbs = new Map<string, HTMLInputElement>();
    const syncGroup = (key: string) => {
      const cb = groupCbs.get(key);
      if (!cb) return;
      const idx = groups.get(key)!;
      let on = 0;
      for (const i of idx) on += checked[i];
      cb.checked = on === idx.length;
      cb.indeterminate = on > 0 && on < idx.length;
    };

    const frag = document.createDocumentFragment();
    let rowBudget = OPEN_ROWS_BUDGET;
    keys.forEach((key, gi) => {
      const idx = groups.get(key)!;
      const isNew = p.moves[idx[0]].newFolder;
      const gcb = el("input", { type: "checkbox", class: "ai-cb", "aria-label": `Toggle all moves to ${key || "root"}` });
      groupCbs.set(key, gcb);
      gcb.addEventListener("change", () => {
        const v = gcb.checked ? 1 : 0;
        for (const i of idx) checked[i] = v;
        gcb.indeterminate = false;
        rowsHost.querySelectorAll<HTMLInputElement>("input.ai-cb").forEach((c) => { c.checked = v === 1; });
        renderFoot();
      });
      const rowsHost = el("div", { class: "ai-group-rows" });
      let filled = false;
      const fill = () => {
        if (filled) return;
        filled = true;
        const f = document.createDocumentFragment();
        for (const i of idx) f.append(moveRow(p.moves[i], i));
        rowsHost.append(f);
      };
      const open = gi < OPEN_GROUPS && rowBudget > 0;
      if (open) { rowBudget -= idx.length; fill(); }
      const det = el("details", { class: "ai-group" },
        el("summary", { class: "ai-group-head" },
          gcb,
          el("span", { class: "ai-group-glyph" }, iconEl("i-folder")),
          el("span", { class: "ai-group-path", title: key || "(root)" }, key ? `${key}/` : "(root)"),
          isNew ? el("span", { class: "ai-badge ai-badge-new" }, "NEW") : null,
          el("span", { class: "ai-group-count" }, idx.length.toLocaleString())),
        rowsHost);
      det.open = open;
      det.addEventListener("toggle", () => { if (det.open) fill(); });
      frag.append(det);
      syncGroup(key);
    });
    list.append(frag);
    list.addEventListener("change", (e) => {
      const t = e.target as HTMLInputElement;
      const i = t.dataset.i;
      if (i === undefined) return;
      const n = Number(i);
      checked[n] = t.checked ? 1 : 0;
      syncGroup(p.moves[n].to);
      renderFoot();
    });
    if (p.moves.length) body.append(list);

    if (p.rejected.length) {
      body.append(el("div", { class: "ai-section ai-warn" },
        el("div", { class: "ai-section-title" }, `⚠ ${plural(p.rejected.length, "rejected suggestion")} (won't be applied)`),
        el("ul", { class: "ai-plain-list" }, ...p.rejected.slice(0, 1000).map((r) =>
          el("li", {}, el("span", { class: "ai-mono" }, r.file), el("span", { class: "ai-dim" }, ` → ${r.to || "(root)"} — `), r.reason))),
        p.rejected.length > 1000 ? el("div", { class: "ai-dim" }, `…and ${p.rejected.length - 1000} more`) : null));
    }
    const nameList = (title: string, names: string[], hintText: string) => {
      if (!names.length) return null;
      const ul = el("ul", { class: "ai-plain-list ai-cols" });
      const det = el("details", { class: "ai-section" },
        el("summary", { class: "ai-section-title" }, `${title} (${names.length.toLocaleString()})`, el("span", { class: "ai-dim" }, ` — ${hintText}`)),
        ul);
      det.addEventListener("toggle", () => {
        if (det.open && !ul.childElementCount) {
          const f = document.createDocumentFragment();
          for (const n of names) f.append(el("li", { class: "ai-mono" }, n));
          ul.append(f);
        }
      }, { once: false });
      return det;
    };
    const ua = nameList("Unassigned", p.unassigned, "the AI didn't mention these; they stay put");
    const uc = nameList("Unchanged", p.unchanged, "already in the suggested folder");
    if (ua) body.append(ua);
    if (uc) body.append(uc);
  }

  async function runApply() {
    if (!plan || busy) return;
    const moves = plan.moves.filter((_, i) => checked[i] === 1).map((m) => ({ file: m.file, to: m.to, rename: m.rename }));
    if (!moves.length) return;
    busy = true; renderFoot();
    try {
      const res = await api.applyPlan(root, moves);
      applied = true;
      busy = false;
      toast(`Moved ${plural(res.done, "file")}${res.failed.length ? ` · ${res.failed.length} failed` : ""}`, res.failed.length ? "error" : "ok");
      onChanged();
      if (closed) return;
      showResult("apply", res);
    } catch (e) {
      busy = false;
      toast(`Apply failed: ${errMsg(e)}`, "error");
      if (!closed) renderFoot();
    }
  }

  // ---------- step 4: result ----------
  function showResult(kind: "apply" | "undo", res: OpResult) {
    step = 4;
    stepEls.forEach((li) => { li.classList.remove("ai-step-on"); li.classList.add("ai-step-done"); });
    body.replaceChildren(
      el("div", { class: "ai-result" },
        el("div", { class: "ai-result-glyph" }, res.failed.length && !res.done ? "⚠" : kind === "apply" ? "✅" : "↩"),
        el("div", { class: "ai-result-title" }, kind === "apply" ? `Moved ${plural(res.done, "file")}` : `Restored ${plural(res.done, "file")}`),
        el("div", { class: "ai-dim" }, kind === "apply"
          ? "You can undo this sort now if it isn't what you wanted."
          : res.done ? "Items are back where they were." : "There was nothing to undo.")),
      failureList(res) ?? "",
    );
    foot.replaceChildren(
      kind === "apply" ? button("↩ Undo", () => void runUndo()) : el("span"),
      el("span", { class: "ai-spacer" }),
      button("Close", () => close(), "lm-btn lm-btn-primary"),
    );
    foot.querySelector<HTMLButtonElement>(".lm-btn-primary")?.focus();
  }

  async function runUndo() {
    if (busy) return;
    busy = true;
    foot.querySelectorAll("button").forEach((b) => (b.disabled = true));
    try {
      const res = await api.undoLast();
      busy = false;
      toast(res.done ? `Restored ${plural(res.done, "file")}` : "Nothing to undo", res.failed.length ? "error" : "ok");
      onChanged();
      if (!closed) showResult("undo", res);
    } catch (e) {
      busy = false;
      toast(`Undo failed: ${errMsg(e)}`, "error");
      if (!closed) foot.querySelectorAll("button").forEach((b) => (b.disabled = false));
    }
  }

  // ---------- footer ----------
  function renderFoot() {
    if (closed || step === 4) return;
    foot.replaceChildren();
    if (confirming) {
      const keep = button("Keep reviewing", () => { confirming = false; renderFoot(); });
      foot.append(
        el("span", { class: "ai-confirm-text" }, "Discard this preview without applying it?"),
        el("span", { class: "ai-spacer" }),
        keep,
        button("Discard", () => close(), "lm-btn ai-btn-danger"));
      keep.focus();
      return;
    }
    if (step === 1) {
      foot.append(el("span", { class: "ai-spacer" }),
        button("Cancel", () => close(), "lm-btn lm-btn-ghost"),
        button("Next: paste the AI's answer →", () => setStep(2), "lm-btn lm-btn-primary"));
      const next = foot.querySelector<HTMLButtonElement>(".lm-btn-primary")!;
      next.disabled = !built;
    } else if (step === 2) {
      const prev = button("← Back", () => setStep(1));
      const go = button(busy ? "Checking…" : "Preview", () => void runPreview(), "lm-btn lm-btn-primary");
      go.disabled = busy || !raw.trim();
      prev.disabled = busy;
      foot.append(prev, el("span", { class: "ai-spacer" }), go);
    } else if (step === 3 && plan) {
      const n = countChecked();
      const prev = button("← Back", () => setStep(2));
      const go = button(busy ? "Moving…" : `Apply ${plural(n, "move")}`, () => void runApply(), "lm-btn lm-btn-primary");
      go.disabled = busy || n === 0;
      prev.disabled = busy;
      foot.append(prev,
        el("span", { class: "ai-dim ai-foot-note" }, n < plan.moves.length ? `${(plan.moves.length - n).toLocaleString()} excluded` : ""),
        el("span", { class: "ai-spacer" }), go);
    }
  }

  // ---------- open ----------
  document.body.append(overlay);
  setStep(1);
  modal.focus();

  api.folderTree(root, 6, 1500).then((t) => {
    tree = t;
  }).catch((e) => {
    treeError = errMsg(e);
  }).finally(() => {
    if (closed) return;
    rebuildPrompt();
    if (step === 1) render();
  });
}

/** Reverts the last applied AI sort; shows a toast with the result. */
export async function undoLastSort(onChanged: () => void): Promise<void> {
  try {
    const res = await api.undoLast();
    if (res.done === 0 && !res.failed.length) {
      toast("Nothing to undo", "info");
      onChanged();
      return;
    }
    let msg = `Restored ${plural(res.done, "file")}`;
    if (res.failed.length) {
      const shown = res.failed.slice(0, 3).map((f) => `${f.item}: ${f.error}`).join("; ");
      msg += ` · ${res.failed.length} failed (${shown}${res.failed.length > 3 ? "; …" : ""})`;
    }
    toast(msg, res.failed.length ? "error" : "ok", res.failed.length ? 8000 : 3500);
    onChanged();
  } catch (e) {
    toast(`Undo failed: ${errMsg(e)}`, "error");
  }
}
