// Pointer-based internal drag & drop. Tauri's native drag-drop handler (enabled by default on
// Windows) swallows HTML5 `drop` events in the webview, so we track the pointer ourselves.

import { el } from "../ui/common";
import { titleFor } from "./paths";

export type DropEffect = "copy" | "move" | "link";

export interface DropTarget {
  path: string;
  /** Turn the hover highlight on/off. */
  highlight(on: boolean): void;
  /** Runs once after hovering for a while (switch tab, expand folder). */
  hover?(): void;
}

export interface DragOpts {
  /** Label for the ghost, e.g. "3 items". */
  label: string;
  /** Icon shown on the ghost. */
  icon?: Node;
  /** Resolve a drop target under the pointer, or null. */
  resolve(target: Element | null): DropTarget | null;
  /** What dropping on `path` would do without modifier keys. */
  defaultEffect(path: string): DropEffect;
  /** `menu` = right-button drag: ask what to do at the drop point. */
  onDrop(path: string, effect: DropEffect, menu: { x: number; y: number } | null): void;
  /** Pointer released without dragging. */
  onClick(): void;
  /** The drag left the window: hand it to the OS so other apps can receive the files. */
  onLeaveWindow?(): void;
}

const THRESHOLD = 5;
const HOVER_MS = 700;
const VERB: Record<DropEffect, string> = { copy: "Copy", move: "Move", link: "Create link in" };

export function trackDrag(down: PointerEvent, o: DragOpts): void {
  const sx = down.clientX;
  const sy = down.clientY;
  const right = down.button === 2;
  let dragging = false;
  let ghost: HTMLElement | null = null;
  let text: HTMLElement | null = null;
  let target: DropTarget | null = null;
  let hoverTimer = 0;
  let mods = { ctrl: false, shift: false, alt: false };
  let lx = sx;
  let ly = sy;

  const effect = (): DropEffect => {
    if (mods.alt || (mods.ctrl && mods.shift)) return "link";
    if (mods.ctrl) return "copy";
    if (mods.shift) return "move";
    return target ? o.defaultEffect(target.path) : "move";
  };
  const setTarget = (t: DropTarget | null) => {
    if (target && t && target.path === t.path) return;
    target?.highlight(false);
    clearTimeout(hoverTimer);
    target = t;
    target?.highlight(true);
    if (t?.hover) hoverTimer = window.setTimeout(() => t.hover!(), HOVER_MS);
  };
  const updateGhost = () => {
    if (!ghost || !text) return;
    ghost.style.transform = `translate(${lx + 14}px, ${ly + 12}px)`;
    const eff = effect();
    ghost.dataset.mode = target ? eff : "none";
    text.textContent = target ? `${VERB[eff]}${eff === "link" ? "" : " to"} ${titleFor(target.path)}` : o.label;
  };
  const readMods = (e: PointerEvent | KeyboardEvent) => (mods = { ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
  const onMove = (e: PointerEvent) => {
    if (!dragging) {
      if (Math.abs(e.clientX - sx) < THRESHOLD && Math.abs(e.clientY - sy) < THRESHOLD) return;
      dragging = true;
      text = el("span", {});
      ghost = el("div", { class: "drag-ghost" }, o.icon ?? null, text);
      document.body.append(ghost);
      document.body.classList.add("dragging");
    }
    readMods(e);
    lx = e.clientX;
    ly = e.clientY;
    if (!right && o.onLeaveWindow && (lx <= 1 || ly <= 1 || lx >= innerWidth - 2 || ly >= innerHeight - 2)) {
      leaveWindow();
      return;
    }
    setTarget(o.resolve(document.elementFromPoint(lx, ly)));
    updateGhost();
  };
  const onKey = (e: KeyboardEvent) => {
    if (!dragging) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setTarget(null);
      finish();
      return;
    }
    if (e.key === "Alt") e.preventDefault();
    readMods(e);
    updateGhost();
  };
  const onUp = (e: PointerEvent) => {
    const t = target;
    const wasDragging = dragging;
    readMods(e);
    const eff = effect();
    finish();
    if (!wasDragging) o.onClick();
    else {
      if (right) swallowContextMenu();
      if (t) o.onDrop(t.path, eff, right ? { x: e.clientX, y: e.clientY } : null);
    }
  };
  const onOut = (e: PointerEvent) => {
    if (dragging && !right && !e.relatedTarget && o.onLeaveWindow) leaveWindow();
  };
  const leaveWindow = () => {
    finish();
    o.onLeaveWindow?.();
  };
  const finish = () => {
    setTarget(null);
    clearTimeout(hoverTimer);
    ghost?.remove();
    ghost = null;
    dragging = false;
    document.body.classList.remove("dragging");
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", finish, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", onKey, true);
    document.removeEventListener("pointerout", onOut, true);
  };
  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", finish, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
  document.addEventListener("pointerout", onOut, true);
}

/** The contextmenu event that follows a right-button drag must not open a menu. */
function swallowContextMenu(): void {
  const stop = (e: Event) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  window.addEventListener("contextmenu", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("contextmenu", stop, true), 150);
}
