// Pointer-based internal drag & drop. Tauri's native drag-drop handler (enabled by default on
// Windows) swallows HTML5 `drop` events in the webview, so we track the pointer ourselves.

import { el } from "../ui/common";

export interface DropTarget {
  path: string;
  /** Turn the hover highlight on/off. */
  highlight(on: boolean): void;
}

export interface DragOpts {
  /** Label for the ghost, e.g. "3 items". */
  label: string;
  /** Resolve a drop target under the pointer, or null. */
  resolve(target: Element | null): DropTarget | null;
  onDrop(path: string, copy: boolean): void;
  /** Pointer released without dragging. */
  onClick(): void;
  /** The drag left the window: hand it to the OS so other apps can receive the files. */
  onLeaveWindow?(): void;
}

const THRESHOLD = 5;

export function trackDrag(down: PointerEvent, o: DragOpts): void {
  const sx = down.clientX;
  const sy = down.clientY;
  let dragging = false;
  let ghost: HTMLElement | null = null;
  let target: DropTarget | null = null;
  let copy = false;
  let lx = sx;
  let ly = sy;

  const setTarget = (t: DropTarget | null) => {
    if (target && t && target.path === t.path) return;
    target?.highlight(false);
    target = t;
    target?.highlight(true);
  };
  const updateGhost = (x: number, y: number) => {
    if (!ghost) return;
    ghost.style.transform = `translate(${x + 14}px, ${y + 12}px)`;
    const verb = copy ? "Copy" : "Move";
    ghost.dataset.mode = copy ? "copy" : "move";
    ghost.textContent = target ? `${verb} ${o.label} to ${target.path.split(/[\\/]/).filter(Boolean).pop() ?? target.path}` : o.label;
  };
  const onMove = (e: PointerEvent) => {
    if (!dragging) {
      if (Math.abs(e.clientX - sx) < THRESHOLD && Math.abs(e.clientY - sy) < THRESHOLD) return;
      dragging = true;
      ghost = el("div", { class: "drag-ghost" });
      document.body.append(ghost);
      document.body.classList.add("dragging");
    }
    copy = e.ctrlKey;
    lx = e.clientX;
    ly = e.clientY;
    if (o.onLeaveWindow && (lx <= 1 || ly <= 1 || lx >= innerWidth - 2 || ly >= innerHeight - 2)) {
      leaveWindow();
      return;
    }
    setTarget(o.resolve(document.elementFromPoint(lx, ly)));
    updateGhost(lx, ly);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && dragging) {
      e.preventDefault();
      e.stopPropagation();
      setTarget(null);
      finish();
    } else if (e.key === "Control" && dragging) {
      copy = e.type === "keydown";
      updateGhost(lx, ly);
    }
  };
  const onUp = (e: PointerEvent) => {
    const t = target;
    const wasDragging = dragging;
    copy = e.ctrlKey;
    finish();
    if (!wasDragging) o.onClick();
    else if (t) o.onDrop(t.path, copy);
  };
  const onOut = (e: PointerEvent) => {
    if (dragging && !e.relatedTarget && o.onLeaveWindow) leaveWindow();
  };
  const leaveWindow = () => {
    finish();
    o.onLeaveWindow?.();
  };
  const finish = () => {
    setTarget(null);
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
