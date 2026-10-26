// Native drag & drop with other applications (Explorer, Discord, browsers, editors…).
// Out: an internal drag that leaves the window becomes an OS drag of the real files.
// In: files dropped from other apps arrive through Tauri's webview drag-drop event.

import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { errMsg, toast } from "../ui/common";

let nativeDragActive = false;

/** Small "N items" badge used as the OS drag image (the plugin wants a PNG data URL). */
function dragImage(label: string): string {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d")!;
  const font = `600 ${13 * dpr}px "Segoe UI", sans-serif`;
  ctx.font = font;
  const w = Math.min(320 * dpr, Math.ceil(ctx.measureText(label).width) + 28 * dpr);
  const h = 30 * dpr;
  c.width = w;
  c.height = h;
  ctx.fillStyle = "#4c8dff";
  ctx.beginPath();
  ctx.roundRect(0, 0, w, h, 8 * dpr);
  ctx.fill();
  ctx.font = font;
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  ctx.fillText(label, 14 * dpr, h / 2, w - 28 * dpr);
  return c.toDataURL("image/png");
}

/** Hands `paths` to the OS as a file drag. Other apps receive a copy. */
export async function startNativeDrag(paths: string[], label: string): Promise<void> {
  if (!paths.length || nativeDragActive) return;
  nativeDragActive = true;
  try {
    await startDrag({ item: paths, icon: dragImage(label), mode: "copy" });
  } catch (e) {
    toast(`Couldn't start the drag: ${errMsg(e)}`, "error");
  } finally {
    // The OS may deliver our own drop back to us right after; ignore it briefly.
    setTimeout(() => (nativeDragActive = false), 300);
  }
}

export interface ExternalDropHandlers {
  /** Folder under the (CSS-pixel) point, or null for the current folder. Highlights it. */
  hover(x: number, y: number): void;
  leave(): void;
  drop(paths: string[], x: number, y: number): void;
}

/** Listens for files dragged in from other applications. */
export async function listenExternalDrops(h: ExternalDropHandlers): Promise<void> {
  await getCurrentWebview().onDragDropEvent((ev) => {
    if (nativeDragActive) return; // our own drag coming back
    const p = ev.payload;
    const dpr = window.devicePixelRatio || 1;
    if (p.type === "over" || p.type === "enter") h.hover(p.position.x / dpr, p.position.y / dpr);
    else if (p.type === "drop") {
      h.leave();
      if (p.paths.length) h.drop(p.paths, p.position.x / dpr, p.position.y / dpr);
    } else h.leave();
  });
}
