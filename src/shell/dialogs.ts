// Small modal dialogs: text prompt and confirm. Promise-based, keyboard friendly.

import { el } from "../ui/common";

let openCount = 0;
export const dialogOpen = () => openCount > 0;

export function modal(content: HTMLElement, onKey: (e: KeyboardEvent) => void, onClose: () => void): () => void {
  const backdrop = el("div", { class: "dlg-backdrop" }, content);
  const prevFocus = document.activeElement as HTMLElement | null;
  openCount++;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    openCount--;
    backdrop.remove();
    onClose();
    prevFocus?.focus({ preventScroll: true });
  };
  backdrop.addEventListener("keydown", (e) => {
    e.stopPropagation();
    onKey(e);
  });
  backdrop.addEventListener("pointerdown", (e) => {
    if (e.target === backdrop) close();
  });
  document.body.append(backdrop);
  return close;
}

export interface PromptOpts {
  title: string;
  label?: string;
  value?: string;
  okLabel?: string;
  /** Select the name without its extension (rename). */
  selectStem?: boolean;
}

const BAD_CHARS = /[<>:"/\\|?*\x00-\x1f]/;

export function promptText(o: PromptOpts): Promise<string | null> {
  return new Promise((resolve) => {
    let result: string | null = null;
    const input = el("input", { class: "dlg-input", type: "text", spellcheck: "false", autocomplete: "off" });
    input.value = o.value ?? "";
    const err = el("div", { class: "dlg-error" });
    const ok = el("button", { class: "btn primary" }, o.okLabel ?? "OK");
    const cancel = el("button", { class: "btn" }, "Cancel");
    const box = el(
      "div",
      { class: "dlg", role: "dialog", "aria-modal": "true" },
      el("div", { class: "dlg-title" }, o.title),
      o.label ? el("div", { class: "dlg-label" }, o.label) : null,
      input,
      err,
      el("div", { class: "dlg-actions" }, cancel, ok),
    );
    const check = (): boolean => {
      const v = input.value.trim();
      let msg: string | null = null;
      if (!v) msg = "The name can't be empty.";
      else if (BAD_CHARS.test(v)) msg = "A name can't contain any of  < > : \" / \\ | ? *";
      else if (v === "." || v === "..") msg = "That name is reserved.";
      err.textContent = msg ?? "";
      ok.disabled = !!msg;
      return !msg;
    };
    const submit = () => {
      if (!check()) return;
      result = input.value.trim();
      close();
    };
    const close = modal(
      box,
      (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          close();
        }
      },
      () => resolve(result),
    );
    input.addEventListener("input", check);
    ok.addEventListener("click", submit);
    cancel.addEventListener("click", () => close());
    input.focus();
    const v = input.value;
    const dot = v.lastIndexOf(".");
    if (o.selectStem && dot > 0) input.setSelectionRange(0, dot);
    else input.select();
  });
}

export interface ConfirmOpts {
  title: string;
  message: string;
  detail?: string[];
  okLabel?: string;
  danger?: boolean;
}

export function confirmDialog(o: ConfirmOpts): Promise<boolean> {
  return new Promise((resolve) => {
    let result = false;
    const ok = el("button", { class: "btn " + (o.danger ? "danger" : "primary") }, o.okLabel ?? "OK");
    const cancel = el("button", { class: "btn" }, "Cancel");
    const detail = o.detail?.length
      ? el(
          "ul",
          { class: "dlg-list" },
          ...o.detail.slice(0, 8).map((d) => el("li", {}, d)),
          o.detail.length > 8 ? el("li", { class: "more" }, `…and ${o.detail.length - 8} more`) : null,
        )
      : null;
    const box = el(
      "div",
      { class: "dlg", role: "alertdialog", "aria-modal": "true" },
      el("div", { class: "dlg-title" }, o.title),
      el("div", { class: "dlg-msg" }, o.message),
      detail,
      el("div", { class: "dlg-actions" }, cancel, ok),
    );
    const close = modal(
      box,
      (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          result = true;
          close();
        } else if (e.key === "Escape") {
          e.preventDefault();
          close();
        }
      },
      () => resolve(result),
    );
    ok.addEventListener("click", () => {
      result = true;
      close();
    });
    cancel.addEventListener("click", () => close());
    ok.focus();
  });
}
