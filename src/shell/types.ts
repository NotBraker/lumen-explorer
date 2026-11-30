// Windows type names ("Text Document"), fetched once per extension.

import { api, type Entry } from "../api";
import { el } from "../ui/common";

const names = new Map<string, string>();
const keyOf = (e: Pick<Entry, "ext" | "isDir">) => (e.isDir ? "/" : e.ext);

export function typeName(e: Pick<Entry, "ext" | "isDir">): string {
  return names.get(keyOf(e)) || (e.isDir ? "File folder" : e.ext ? `${e.ext.toUpperCase()} File` : "File");
}

/** Loads the names the entries need (cheap: only new extensions). */
export async function loadTypeNames(entries: Entry[]): Promise<void> {
  const want = new Set<string>();
  for (const e of entries) {
    const k = keyOf(e);
    if (!names.has(k)) want.add(k);
  }
  if (!want.size) return;
  const exts = [...want].slice(0, 3000);
  try {
    const r = await api.typeNames(exts);
    exts.forEach((x, i) => names.set(x, r[i] ?? ""));
  } catch {
    /* generic names are fine */
  }
}

let showExt = true;
export const setShowExt = (on: boolean) => (showExt = on);

/** Name as displayed: shortcuts never show their extension, other files only when enabled. */
export function displayName(e: Entry): string {
  if (e.isDir || !e.ext) return e.name;
  const hide = e.ext === "lnk" || e.ext === "url" || !showExt;
  return hide && e.name.length > e.ext.length + 1 ? e.name.slice(0, -e.ext.length - 1) : e.name;
}

/** Four plain lines: Explorer's "View" glyph, which the icon font doesn't have. */
export function viewGlyph(): HTMLElement {
  const s = el("span", { class: "fl view-glyph", "aria-hidden": "true" });
  s.append(el("i"), el("i"), el("i"), el("i"));
  return s;
}
