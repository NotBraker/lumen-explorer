// Lightweight popup menu used for the context menu and toolbar dropdowns.

import { el } from "../ui/common";

export type MenuItem =
  | {
      label: string;
      action: () => void;
      shortcut?: string;
      icon?: string;
      disabled?: boolean;
      danger?: boolean;
      checked?: boolean;
    }
  | { heading: string }
  | "sep";

let current: { node: HTMLElement; close: () => void } | null = null;

export function closeMenu(): void {
  current?.close();
}

export function menuOpen(): boolean {
  return current !== null;
}

/** Shows a menu at viewport coords (or below an anchor element). */
export function showMenu(items: MenuItem[], at: { x: number; y: number } | HTMLElement): void {
  closeMenu();
  const buttons: HTMLButtonElement[] = [];
  const node = el("div", { class: "menu", role: "menu", tabindex: -1 });
  for (const it of items) {
    if (it === "sep") {
      node.append(el("div", { class: "menu-sep" }));
      continue;
    }
    if ("heading" in it) {
      node.append(el("div", { class: "menu-heading" }, it.heading));
      continue;
    }
    const b = el(
      "button",
      {
        class: "menu-item" + (it.danger ? " danger" : "") + (it.checked ? " checked" : ""),
        role: "menuitem",
        disabled: !!it.disabled,
      },
      el("span", { class: "mi-icon" }, it.checked ? "✓" : it.icon ?? ""),
      el("span", { class: "mi-label" }, it.label),
      el("span", { class: "mi-key" }, it.shortcut ?? ""),
    );
    b.addEventListener("click", () => {
      close();
      it.action();
    });
    b.addEventListener("pointerenter", () => b.focus({ preventScroll: true }));
    buttons.push(b);
    node.append(b);
  }
  document.body.append(node);

  // keep inside the window
  const r = node.getBoundingClientRect();
  let x: number, y: number;
  if (at instanceof HTMLElement) {
    const a = at.getBoundingClientRect();
    x = a.left;
    if (x + r.width > innerWidth - 4) x = a.right - r.width;
    y = a.bottom + 4;
  } else {
    x = at.x;
    y = at.y;
    if (y + r.height > innerHeight - 4) y = y - r.height;
  }
  x = Math.max(4, Math.min(x, innerWidth - r.width - 4));
  y = Math.max(4, Math.min(y, innerHeight - r.height - 4));
  node.style.left = x + "px";
  node.style.top = y + "px";

  const onDown = (e: Event) => {
    if (!node.contains(e.target as Node)) close();
  };
  const onKey = (e: KeyboardEvent) => {
    const enabled = buttons.filter((b) => !b.disabled);
    const idx = enabled.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown") enabled[(idx + 1) % enabled.length]?.focus();
    else if (e.key === "ArrowUp") enabled[(idx - 1 + enabled.length) % enabled.length]?.focus();
    else if (e.key === "Enter" || e.key === " ") {
      if (idx >= 0) enabled[idx].click();
    } else if (e.key !== "Tab") {
      close();
      return; // let shortcuts through
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const close = () => {
    if (current?.node !== node) return;
    current = null;
    node.remove();
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", close);
    window.removeEventListener("resize", close);
    window.removeEventListener("wheel", onDown, true);
  };
  current = { node, close };
  // defer so the opening click doesn't immediately close it
  setTimeout(() => {
    if (current?.node !== node) return;
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("wheel", onDown, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
  });
  window.addEventListener("keydown", onKey, true);
  node.focus({ preventScroll: true });
}
