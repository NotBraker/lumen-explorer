// "Ask AI": builds a copyable context prompt (folder tree + selection + question).
import { api, type Entry, type FolderTree } from "../api";
import { copyText, el, errMsg, toast } from "../ui/common";
import { button, openModal, plural, spinner } from "./modal";
import { rootName } from "../ai/prompt";
import { buildAskPrompt, contentEligible, QUICK_QUESTIONS, type AskFile } from "../ai/askPrompt";

const Q_KEY = "lumen.ask.lastQuestion";

export function openAskAi(root: string, selected: Entry[]): void {
  const m = openModal({
    title: "Ask AI", glyph: "💬",
    sub: selected.length ? `${plural(selected.length, "item")} in ${rootName(root)}` : rootName(root),
  });
  let tree: FolderTree | null = null;
  let treeError: string | null = null;
  let ready = false;
  let files: AskFile[] | null = null;
  let filesLoading = false;
  let includeFiles = false;
  let timer: number | undefined;
  const eligible = contentEligible(selected);
  m.onClose(() => { clearTimeout(timer); tree = null; files = null; });

  let question = "";
  try { question = localStorage.getItem(Q_KEY) ?? ""; } catch { /* ignore */ }

  const qArea = el("textarea", {
    class: "ai-textarea ai-hint tl-ask-q", rows: 3, spellcheck: "true", "aria-label": "Your question",
    placeholder: "What do you want to ask about these files?",
  });
  qArea.value = question;
  qArea.addEventListener("input", () => { question = qArea.value; saveQ(); schedule(); });

  const chips = el("div", { class: "tl-chips" }, ...QUICK_QUESTIONS.map((q) => {
    const b = el("button", { class: "tl-chip", type: "button" }, q);
    b.addEventListener("click", () => { question = q; qArea.value = q; saveQ(); rebuild(); qArea.focus(); });
    return b;
  }));

  const filesCb = el("input", { type: "checkbox", class: "ai-cb" });
  filesCb.addEventListener("change", () => { includeFiles = filesCb.checked; if (includeFiles) void loadFiles(); else rebuild(); });
  const filesRow = eligible.length
    ? el("label", { class: "tl-check" }, filesCb, `Include file contents (${plural(eligible.length, "text file")})`)
    : null;

  const promptArea = el("textarea", { class: "ai-textarea ai-prompt", readonly: true, spellcheck: "false", "aria-label": "Prompt" });
  const stats = el("div", { class: "ai-stats" });
  const warn = el("div", { class: "ai-inline-warn" });
  warn.hidden = true;

  function saveQ() {
    try { localStorage.setItem(Q_KEY, question.slice(0, 4000)); } catch { /* ignore */ }
  }
  function schedule() { clearTimeout(timer); timer = window.setTimeout(rebuild, 150); }

  async function loadFiles() {
    if (files || filesLoading) { rebuild(); return; }
    filesLoading = true;
    rebuild();
    const out: AskFile[] = [];
    for (const e of eligible) {
      try {
        const p = await api.readTextPreview(e.path, 24 * 1024);
        if (m.closed) return;
        if (!p.binary) out.push({ name: e.name, text: p.text, truncated: p.truncated });
      } catch { /* unreadable: skip */ }
    }
    if (m.closed) return;
    files = out;
    filesLoading = false;
    rebuild();
  }

  function rebuild() {
    if (m.closed || !ready) return;
    const built = buildAskPrompt({ root, tree, selected, question, files: includeFiles && files ? files : undefined });
    promptArea.value = built.text;
    stats.replaceChildren(
      el("span", { class: "ai-chip" }, plural(selected.length, "item")),
      el("span", { class: "ai-chip" }, `${built.text.length.toLocaleString()} chars`));
    const msgs = [
      treeError ? `Couldn't read the folder tree (${treeError}).` : null,
      includeFiles && filesLoading ? "Reading file contents…" : null,
      built.warning,
    ].filter(Boolean);
    warn.textContent = msgs.join(" ");
    warn.hidden = !msgs.length;
  }

  const copyBtn = button("📋 Copy prompt", async () => {
    if (!ready) return;
    try {
      await copyText(promptArea.value);
      toast("Prompt copied — paste it into ChatGPT, Claude, Gemini…", "ok");
      copyBtn.textContent = "✓ Copied";
      setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = "📋 Copy prompt"; }, 1800);
    } catch (e) { toast(`Copy failed: ${errMsg(e)}`, "error"); }
  }, "lm-btn lm-btn-primary");
  copyBtn.disabled = true;

  m.body.replaceChildren(spinner("Reading folder structure…"));
  m.foot.replaceChildren(
    el("span", { class: "ai-dim ai-foot-note" }, "Only names, sizes and dates are included — never full paths."),
    el("span", { class: "ai-spacer" }),
    button("Close", () => m.close(), "lm-btn lm-btn-ghost"),
    copyBtn);

  api.folderTree(root, 4, 800).then((t) => { tree = t; }).catch((e) => { treeError = errMsg(e); }).finally(() => {
    if (m.closed) return;
    ready = true;
    copyBtn.disabled = false;
    m.body.replaceChildren(
      el("label", { class: "ai-label" }, "Your question"),
      qArea,
      chips,
      filesRow ?? "",
      el("div", { class: "ai-prompt-head" }, el("label", { class: "ai-label" }, "Prompt"), stats),
      warn,
      promptArea);
    rebuild();
    qArea.focus();
  });
}
