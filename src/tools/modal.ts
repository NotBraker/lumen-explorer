// Shared modal frame for the tool windows. Reuses the AI Sort look (organizer.css) + .lm-btn buttons.
import "../media/media.css";
import "../ai/organizer.css";
import "./tools.css";
import { el } from "../ui/common";

export interface Modal {
  readonly overlay: HTMLElement;
  readonly modal: HTMLElement;
  readonly head: HTMLElement;
  /** Extra header area (right of the title, before the close button). */
  readonly headExtra: HTMLElement;
  readonly sub: HTMLElement;
  readonly body: HTMLElement;
  readonly foot: HTMLElement;
  /** True once closed; check after every await. */
  readonly closed: boolean;
  close(): void;
  /** Register cleanup (observers, timers, blob URLs). Runs once on close. */
  onClose(fn: () => void): void;
  /** Make sure focus is inside the modal (after re-renders). */
  refocus(): void;
}

export interface ModalOptions {
  title: string;
  glyph: string;
  sub?: string;
  /** Extra class on .ai-modal (width variants). */
  cls?: string;
  /** Return false to veto closing (e.g. while busy). */
  canClose?: () => boolean;
  /** Called on Esc before closing; return true when the key was consumed (e.g. dismiss a confirm). */
  onEscape?: () => boolean;
}

const FOCUSABLE =
  "button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), summary, a[href], [tabindex]:not([tabindex='-1'])";

/** Single active tool window: opening one closes the previous. */
let activeTool: (() => void) | null = null;

export function openModal(opts: ModalOptions): Modal {
  activeTool?.();
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const cleanups: (() => void)[] = [];
  let closed = false;

  const closeBtn = el("button", { class: "lm-vbtn ai-x", type: "button", title: "Close (Esc)", "aria-label": "Close" }, "✕");
  const sub = el("span", { class: "ai-sub" }, opts.sub ?? "");
  const headExtra = el("div", { class: "tl-head-extra" });
  const head = el("div", { class: "ai-head" },
    el("div", { class: "ai-title" }, el("span", { class: "ai-title-glyph" }, opts.glyph), opts.title, sub),
    headExtra,
    closeBtn);
  const body = el("div", { class: "ai-body" });
  const foot = el("div", { class: "ai-foot" });
  const modal = el("div", {
    class: `ai-modal tl-modal ${opts.cls ?? ""}`, role: "dialog", "aria-modal": "true", "aria-label": opts.title, tabindex: "-1",
  }, head, body, foot);
  const overlay = el("div", { class: "ai-overlay tl-overlay" }, modal);

  const requestClose = () => {
    if (opts.canClose && !opts.canClose()) return;
    close();
  };
  closeBtn.addEventListener("click", requestClose);

  let downOnBackdrop = false;
  overlay.addEventListener("mousedown", (e) => { downOnBackdrop = e.target === overlay; });
  overlay.addEventListener("click", (e) => { if (downOnBackdrop && e.target === overlay) requestClose(); downOnBackdrop = false; });

  const isTop = () => {
    const all = document.querySelectorAll('[aria-modal="true"]');
    return all.length > 0 && all[all.length - 1] === modal;
  };

  // Window capture: Esc works even when focus fell to <body> (e.g. after a re-render or a canvas click).
  const onWinKey = (e: KeyboardEvent) => {
    if (closed || !isTop()) return;
    if (!overlay.contains(e.target as Node)) {
      // Focus escaped the modal: keep the keyboard away from the shell.
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        if (!(opts.onEscape && opts.onEscape())) requestClose();
      } else if (e.key === "Tab") {
        e.preventDefault();
        modal.focus();
      }
    }
  };
  window.addEventListener("keydown", onWinKey, true);

  overlay.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      if (!(opts.onEscape && opts.onEscape())) requestClose();
      return;
    }
    if (e.key === "Tab") {
      const f = Array.from(modal.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null);
      if (!f.length) return;
      const i = f.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && (i === -1 || i === f.length - 1)) { e.preventDefault(); f[0].focus(); }
    }
  });
  overlay.addEventListener("keyup", (e) => e.stopPropagation());

  function close() {
    if (closed) return;
    closed = true;
    window.removeEventListener("keydown", onWinKey, true);
    for (const fn of cleanups.splice(0)) { try { fn(); } catch { /* ignore */ } }
    overlay.remove();
    overlay.replaceChildren();
    if (activeTool === close) activeTool = null;
    if (prevFocus && prevFocus.isConnected) prevFocus.focus();
  }
  activeTool = close;

  document.body.append(overlay);
  modal.focus();

  return {
    overlay, modal, head, headExtra, sub, body, foot,
    get closed() { return closed; },
    close,
    onClose(fn) { if (closed) fn(); else cleanups.push(fn); },
    refocus() {
      if (closed) return;
      const a = document.activeElement;
      if (!a || a === document.body || !a.isConnected || !overlay.contains(a)) modal.focus();
    },
  };
}

export function button(label: string, onClick: () => void, cls = "lm-btn", title?: string): HTMLButtonElement {
  const b = el("button", { class: cls, type: "button", title }, label);
  b.addEventListener("click", onClick);
  return b;
}

export function plural(n: number, one: string, many = one + "s"): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** Path of `p` relative to `root` (case-insensitive prefix, Windows separators). "" when equal. */
export function relPath(root: string, p: string): string {
  const r = root.replace(/[\\/]+$/, "");
  if (p.length >= r.length && p.slice(0, r.length).toLowerCase() === r.toLowerCase()) {
    const rest = p.slice(r.length);
    if (rest === "" || rest[0] === "\\" || rest[0] === "/") return rest.replace(/^[\\/]+/, "");
  }
  return p;
}

/** Parent folder of a Windows path ("C:\\a\\b.txt" -> "C:\\a"). */
export function parentOf(p: string): string {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  if (i < 0) return "";
  const parent = p.slice(0, i);
  return /^[A-Za-z]:$/.test(parent) ? parent + "\\" : parent;
}

export function spinner(text: string): HTMLElement {
  return el("div", { class: "ai-loading" }, el("span", { class: "ai-spinner" }), text);
}
