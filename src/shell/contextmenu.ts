// Windows 11 style popup menus: icon row, submenus, check marks, keyboard navigation.

import { el, fl } from "../ui/common";

export interface MenuAction {
  label: string;
  action?: () => void;
  shortcut?: string;
  icon?: string;
  /** A ready-made icon node (e.g. an app icon) instead of `icon`. */
  node?: () => Node;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  /** Bullet instead of a tick (one choice out of several). */
  radio?: boolean;
  /** Keep the menu open after clicking (check lists). */
  keep?: boolean;
  sub?: () => MenuItem[] | Promise<MenuItem[]>;
}
export type MenuItem = MenuAction | { heading: string } | { row: MenuAction[] } | "sep";

type Anchor = { x: number; y: number } | HTMLElement;

interface Level {
  node: HTMLElement;
  buttons: HTMLButtonElement[];
  /** The parent item that opened this submenu. */
  owner: HTMLButtonElement | null;
}

const levels: Level[] = [];
let detach: (() => void) | null = null;

export function closeMenu(): void {
  popTo(0);
  detach?.();
  detach = null;
}

export function menuOpen(): boolean {
  return levels.length > 0;
}

function popTo(n: number): void {
  while (levels.length > n) {
    const l = levels.pop()!;
    l.owner?.classList.remove("open");
    l.node.remove();
  }
}

const isGlyph = (s: string) => /^[-]$/.test(s);

function iconNode(it: MenuAction): Node {
  if (it.checked) return fl(it.radio ? "" : "");
  if (it.node) return it.node();
  if (it.icon && isGlyph(it.icon)) return fl(it.icon);
  return document.createTextNode(it.icon ?? "");
}

function build(items: MenuItem[], owner: HTMLButtonElement | null): Level {
  const depth = levels.length;
  const buttons: HTMLButtonElement[] = [];
  const node = el("div", { class: "menu", role: "menu", tabindex: -1 });
  let timer = 0;

  const run = (it: MenuAction) => {
    if (!it.keep) closeMenu();
    it.action?.();
  };
  const enter = (b: HTMLButtonElement, it: MenuAction) => {
    b.addEventListener("pointerenter", () => {
      b.focus({ preventScroll: true });
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (levels[depth + 1]?.owner === b) return;
        popTo(depth + 1);
        if (it.sub && !it.disabled) void openSub(b, it);
      }, 180);
    });
    b.addEventListener("pointerleave", () => clearTimeout(timer));
  };

  for (const it of items) {
    if (it === "sep") {
      if (node.lastElementChild && !node.lastElementChild.classList.contains("menu-sep")) node.append(el("div", { class: "menu-sep" }));
      continue;
    }
    if ("heading" in it) {
      node.append(el("div", { class: "menu-heading" }, it.heading));
      continue;
    }
    if ("row" in it) {
      const row = el("div", { class: "menu-row" });
      for (const a of it.row) {
        const b = el("button", { class: "menu-ibtn", role: "menuitem", title: a.label + (a.shortcut ? ` (${a.shortcut})` : ""), "aria-label": a.label, disabled: !!a.disabled }, iconNode(a));
        b.addEventListener("click", () => run(a));
        enter(b, a);
        buttons.push(b);
        row.append(b);
      }
      node.append(row);
      continue;
    }
    const b = el(
      "button",
      {
        class: "menu-item" + (it.danger ? " danger" : "") + (it.checked ? " checked" : ""),
        role: it.checked === undefined ? "menuitem" : it.radio ? "menuitemradio" : "menuitemcheckbox",
        "aria-checked": it.checked === undefined ? undefined : String(it.checked),
        "aria-haspopup": it.sub ? "menu" : undefined,
        disabled: !!it.disabled,
      },
      el("span", { class: "mi-icon" }, iconNode(it)),
      el("span", { class: "mi-label" }, it.label),
      it.sub ? fl("", "mi-more") : el("span", { class: "mi-key" }, it.shortcut ?? ""),
    );
    b.addEventListener("click", () => {
      if (it.sub) {
        if (levels[depth + 1]?.owner !== b) void openSub(b, it);
        return;
      }
      if (it.keep && it.checked !== undefined) {
        it.checked = !it.checked;
        b.classList.toggle("checked", it.checked);
        b.querySelector(".mi-icon")!.replaceChildren(iconNode(it));
      }
      run(it);
    });
    (b as unknown as { _open?: () => void })._open = it.sub ? () => void openSub(b, it) : undefined;
    enter(b, it);
    buttons.push(b);
    node.append(b);
  }
  if (node.lastElementChild?.classList.contains("menu-sep")) node.lastElementChild.remove();
  return { node, buttons, owner };
}

async function openSub(b: HTMLButtonElement, it: MenuAction): Promise<void> {
  const at = levels.findIndex((l) => l.buttons.includes(b));
  if (at < 0) return;
  popTo(at + 1);
  let items: MenuItem[];
  try {
    items = await it.sub!();
  } catch {
    items = [];
  }
  // closed, or another item opened, while loading
  if (levels.length !== at + 1 || !b.isConnected) return;
  if (!items.length) items = [{ label: "(Empty)", disabled: true }];
  const l = build(items, b);
  levels.push(l);
  b.classList.add("open");
  document.body.append(l.node);
  const a = b.getBoundingClientRect();
  const r = l.node.getBoundingClientRect();
  let x = a.right - 2;
  if (x + r.width > innerWidth - 4) x = a.left - r.width + 2;
  place(l.node, x, a.top - 5);
}

function place(node: HTMLElement, x: number, y: number): void {
  const r = node.getBoundingClientRect();
  node.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + "px";
  node.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + "px";
}

/** Shows a menu at viewport coords (or below an anchor element). */
export function showMenu(items: MenuItem[], at: Anchor): void {
  closeMenu();
  const l = build(items, null);
  levels.push(l);
  document.body.append(l.node);
  const r = l.node.getBoundingClientRect();
  if (at instanceof HTMLElement) {
    const a = at.getBoundingClientRect();
    place(l.node, a.left + r.width > innerWidth - 4 ? a.right - r.width : a.left, a.bottom + 4);
  } else place(l.node, at.x, at.y + r.height > innerHeight - 4 ? Math.max(4, at.y - r.height) : at.y);

  const inside = (t: EventTarget | null) => levels.some((v) => v.node.contains(t as Node));
  const onDown = (e: Event) => {
    if (inside(e.target)) return;
    closeMenu();
    // a click on the button that opened this menu only closes it
    if (at instanceof HTMLElement && at.contains(e.target as Node) && e.type === "pointerdown") {
      at.addEventListener("click", (c) => c.stopImmediatePropagation(), { capture: true, once: true });
    }
  };
  const onKey = (e: KeyboardEvent) => {
    const top = levels[levels.length - 1];
    if (!top) return;
    const enabled = top.buttons.filter((b) => !b.disabled);
    const idx = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const cur = enabled[idx] as (HTMLButtonElement & { _open?: () => void }) | undefined;
    if (e.key === "Escape") {
      if (levels.length > 1) back();
      else closeMenu();
    } else if (e.key === "ArrowDown") enabled[(idx + 1) % enabled.length]?.focus();
    else if (e.key === "ArrowUp") enabled[(idx - 1 + enabled.length) % enabled.length]?.focus();
    else if (e.key === "ArrowRight" && cur?.classList.contains("menu-ibtn")) enabled[(idx + 1) % enabled.length]?.focus();
    else if (e.key === "ArrowRight" && cur?._open) {
      cur._open();
      setTimeout(() => levels[levels.length - 1]?.buttons.find((b) => !b.disabled)?.focus(), 30);
    } else if (e.key === "ArrowLeft") {
      if (cur?.classList.contains("menu-ibtn")) enabled[(idx - 1 + enabled.length) % enabled.length]?.focus();
      else if (levels.length > 1) back();
    } else if (e.key === "Home") enabled[0]?.focus();
    else if (e.key === "End") enabled[enabled.length - 1]?.focus();
    else if (e.key === "Enter" || e.key === " ") cur?.click();
    else if (e.key.length === 1 && !e.ctrlKey && !e.altKey) {
      // first-letter navigation
      const k = e.key.toLowerCase();
      const order = [...enabled.slice(idx + 1), ...enabled.slice(0, idx + 1)];
      order.find((b) => b.querySelector(".mi-label")?.textContent?.toLowerCase().startsWith(k))?.focus();
    } else if (!["Tab", "Shift", "Control", "Alt"].includes(e.key)) {
      closeMenu();
      return; // let shortcuts through
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const back = () => {
    const owner = levels[levels.length - 1].owner;
    popTo(levels.length - 1);
    owner?.focus();
  };
  const close = () => closeMenu();
  const prevFocus = document.activeElement as HTMLElement | null;
  // defer so the opening click doesn't immediately close it
  const t = setTimeout(() => {
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("wheel", onDown, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
  });
  window.addEventListener("keydown", onKey, true);
  detach = () => {
    clearTimeout(t);
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("wheel", onDown, true);
    window.removeEventListener("blur", close);
    window.removeEventListener("resize", close);
    window.removeEventListener("keydown", onKey, true);
    if (document.activeElement === document.body) prevFocus?.focus({ preventScroll: true });
  };
  l.node.focus({ preventScroll: true });
}
