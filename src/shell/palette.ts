// Command palette (Ctrl+K / Ctrl+Shift+P): one input, fuzzy-ranked commands, places and folders.
// A modal overlay (aria-modal) so the global shortcut handler stays out of the way while open.

import { el, fl } from "../ui/common";

export interface Command {
  id: string;
  label: string;
  /** Group label shown on the right (e.g. "Action", "Recent"). */
  group: string;
  /** Secondary text, e.g. a folder path. Also matched, with a lower weight. */
  hint?: string;
  shortcut?: string;
  icon?: string;
  disabled?: boolean;
  run: () => void;
}

const MAX_RESULTS = 60;
let openClose: (() => void) | null = null;

export const paletteOpen = () => openClose !== null;

/** Fuzzy subsequence match. Returns null when `q` isn't a subsequence of `text`. */
export function fuzzy(q: string, text: string): { score: number; hits: number[] } | null {
  const query = q.toLowerCase().replace(/\s+/g, "");
  if (!query) return { score: 0, hits: [] };
  const t = text.toLowerCase();
  const hits: number[] = [];
  let score = 0;
  let from = 0;
  let prev = -2;
  for (const ch of query) {
    let idx = t.indexOf(ch, from);
    if (idx < 0) return null;
    // prefer an occurrence at a word start if there is one before the next mismatch
    if (idx !== prev + 1 && !isBoundary(text, idx)) {
      for (let j = idx + 1; j < t.length; j++) {
        if (t[j] === ch && isBoundary(text, j)) {
          idx = j;
          break;
        }
      }
    }
    let s = 1;
    if (idx === 0) s += 8;
    else if (isBoundary(text, idx)) s += 6;
    if (idx === prev + 1) s += 5;
    s -= Math.min(3, (idx - from) * 0.15);
    score += s;
    hits.push(idx);
    prev = idx;
    from = idx + 1;
  }
  const sub = t.indexOf(q.toLowerCase().trim());
  if (sub === 0) score += 12;
  else if (sub > 0) score += 6;
  score -= t.length * 0.03;
  return { score, hits };
}

function isBoundary(text: string, i: number): boolean {
  if (i === 0) return true;
  const p = text[i - 1];
  if (/[\s\-_.\\/:(\[]/.test(p)) return true;
  const c = text[i];
  return c >= "A" && c <= "Z" && p >= "a" && p <= "z";
}

function highlight(text: string, hits: number[]): (Node | string)[] {
  if (!hits.length) return [text];
  const out: (Node | string)[] = [];
  const set = new Set(hits);
  let run = "";
  let inHit = false;
  const flush = () => {
    if (!run) return;
    out.push(inHit ? el("mark", {}, run) : run);
    run = "";
  };
  for (let i = 0; i < text.length; i++) {
    const h = set.has(i);
    if (h !== inHit) {
      flush();
      inHit = h;
    }
    run += text[i];
  }
  flush();
  return out;
}

interface Ranked {
  c: Command;
  hits: number[];
  score: number;
}

/** Opens the palette. `source(query)` returns the candidate commands for the current query. */
export function openPalette(source: (query: string) => Command[], placeholder = "Type a command, folder or path…"): void {
  openClose?.();
  const prevFocus = document.activeElement as HTMLElement | null;
  const input = el("input", {
    class: "pal-input",
    type: "text",
    spellcheck: "false",
    autocomplete: "off",
    placeholder,
    "aria-label": "Command",
    role: "combobox",
    "aria-expanded": "true",
    "aria-controls": "pal-list",
  });
  const list = el("div", { class: "pal-list", id: "pal-list", role: "listbox" });
  const box = el("div", { class: "pal", role: "dialog", "aria-modal": "true", "aria-label": "Command palette" }, input, list);
  const backdrop = el("div", { class: "pal-backdrop" }, box);

  let ranked: Ranked[] = [];
  let sel = 0;
  let nodes: HTMLElement[] = [];

  const rank = () => {
    const q = input.value.trim();
    const all = source(q);
    if (!q) {
      ranked = all.slice(0, MAX_RESULTS * 2).map((c) => ({ c, hits: [], score: 0 }));
    } else {
      const out: Ranked[] = [];
      for (const c of all) {
        if (c.id.startsWith("goto:")) {
          out.push({ c, hits: [], score: 1e6 }); // typed paths always come first
          continue;
        }
        const m = fuzzy(q, c.label);
        const h = c.hint ? fuzzy(q, c.hint) : null;
        if (!m && !h) continue;
        const score = Math.max(m ? m.score : -Infinity, h ? h.score * 0.6 - 4 : -Infinity) - (c.disabled ? 20 : 0);
        out.push({ c, hits: m ? m.hits : [], score });
      }
      out.sort((a, b) => b.score - a.score);
      ranked = out.slice(0, MAX_RESULTS);
    }
    sel = ranked.findIndex((r) => !r.c.disabled);
    if (sel < 0) sel = 0;
    render();
  };

  const render = () => {
    nodes = ranked.map((r, i) => {
      const c = r.c;
      const row = el(
        "div",
        {
          class: "pal-item" + (c.disabled ? " disabled" : ""),
          role: "option",
          id: `pal-opt-${i}`,
          "aria-disabled": c.disabled ? "true" : undefined,
        },
        el("span", { class: "pal-icon" }, c.icon ? fl(c.icon) : null),
        el("span", { class: "pal-text" }, el("span", { class: "pal-label" }, ...highlight(c.label, r.hits)), c.hint ? el("span", { class: "pal-hint" }, c.hint) : null),
        c.shortcut ? el("kbd", { class: "pal-key" }, c.shortcut) : null,
        el("span", { class: "pal-group" }, c.group),
      );
      row.addEventListener("pointermove", () => {
        if (sel !== i) setSel(i, false);
      });
      row.addEventListener("click", () => choose(i));
      return row;
    });
    list.replaceChildren(...nodes);
    if (!nodes.length) list.append(el("div", { class: "pal-empty" }, "No matching commands"));
    setSel(sel, true);
  };

  const setSel = (i: number, scroll: boolean) => {
    nodes[sel]?.classList.remove("on");
    sel = i;
    const n = nodes[sel];
    if (!n) {
      input.removeAttribute("aria-activedescendant");
      return;
    }
    n.classList.add("on");
    input.setAttribute("aria-activedescendant", n.id);
    if (scroll) n.scrollIntoView({ block: "nearest" });
  };

  const step = (d: number) => {
    const n = ranked.length;
    if (!n) return;
    let i = sel;
    for (let k = 0; k < n; k++) {
      i = Math.max(0, Math.min(n - 1, i + d));
      if (!ranked[i].c.disabled || i === 0 || i === n - 1) break;
    }
    setSel(i, true);
  };

  const choose = (i: number) => {
    const r = ranked[i];
    if (!r || r.c.disabled) return;
    close();
    r.c.run();
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    openClose = null;
    backdrop.remove();
    prevFocus?.focus({ preventScroll: true });
  };
  openClose = close;

  input.addEventListener("input", rank);
  // no stopPropagation: the global handler still blocks WebView defaults (Ctrl+P…) and then
  // bails because an aria-modal overlay is open
  backdrop.addEventListener("keydown", (e) => {
    switch (e.key) {
      case "ArrowDown":
        step(1);
        break;
      case "ArrowUp":
        step(-1);
        break;
      case "PageDown":
        step(8);
        break;
      case "PageUp":
        step(-8);
        break;
      case "Enter":
        choose(sel);
        break;
      case "Escape":
        close();
        break;
      case "Tab":
        break; // keep focus in the input
      default:
        return;
    }
    e.preventDefault();
  });
  backdrop.addEventListener("pointerdown", (e) => {
    if (e.target === backdrop) close();
  });

  document.body.append(backdrop);
  input.focus();
  rank();
}
