// Keyboard shortcut dispatch. One window listener (bubble phase, so overlays/dialogs that
// stop propagation win). Shortcuts marked `global` also fire while typing in an input.

export interface Binding {
  /** e.g. "ctrl+shift+n", "alt+arrowleft", "f5", "delete" */
  keys: string | string[];
  run: (e: KeyboardEvent) => void | false;
  global?: boolean;
}

/** Normalised combo string for an event. */
export function comboOf(e: KeyboardEvent): string {
  let k = e.key.toLowerCase();
  if (k === " ") k = "space";
  if (k === "control" || k === "shift" || k === "alt" || k === "meta") return k;
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("ctrl");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  parts.push(k);
  return parts.join("+");
}

export function isTyping(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT";
}

/** Browser/WebView defaults that must never run inside the app. */
const BLOCK_DEFAULT = new Set([
  "f5", "ctrl+r", "ctrl+shift+r", "ctrl+p", "ctrl+f", "ctrl+g", "f3", "ctrl+s", "ctrl+o", "ctrl+n",
  "ctrl+t", "ctrl+w", "ctrl+l", "ctrl+tab", "ctrl+shift+tab", "alt+arrowleft", "alt+arrowright",
  "ctrl+shift+n", "ctrl+shift+a", "ctrl+u", "ctrl+j", "ctrl+h", "f7", "ctrl+d",
  // zoom (we zoom tiles, never the page) and our own v2 shortcuts
  "ctrl+=", "ctrl++", "ctrl+shift++", "ctrl+shift+=", "ctrl+-", "ctrl+shift+_", "ctrl+0",
  "ctrl+e", "ctrl+y", "ctrl+z", "f6", "f10", "shift+f10", "f11", "f12", "ctrl+shift+i", "ctrl+shift+c", "ctrl+f4", "alt+p", "alt+d",
  "ctrl+k", "ctrl+shift+p", "ctrl+shift+e", "ctrl+shift+q", "ctrl+`", "alt+enter",
]);

export function installKeys(
  bindings: Binding[],
  opts: { blocked: () => boolean; fallback: (e: KeyboardEvent) => void },
): void {
  const map = new Map<string, Binding>();
  for (const b of bindings) for (const k of Array.isArray(b.keys) ? b.keys : [b.keys]) map.set(k, b);

  window.addEventListener("keydown", (e) => {
    const combo = comboOf(e);
    const handledElsewhere = e.defaultPrevented; // a widget / overlay consumed it
    if (BLOCK_DEFAULT.has(combo) && !(isTyping(e.target) && (combo === "ctrl+z" || combo === "ctrl+y"))) e.preventDefault();
    if (handledElsewhere) return;
    // modal overlays (viewer, AI Sort, our dialogs) own the keyboard
    if (document.querySelector('[aria-modal="true"]')) return;
    if (opts.blocked()) return;
    // let focused buttons activate normally
    if ((combo === "enter" || combo === "space") && e.target instanceof HTMLButtonElement) return;
    const typing = isTyping(e.target);
    const b = map.get(combo);
    if (b && (!typing || b.global)) {
      if (b.run(e) !== false) e.preventDefault();
      return;
    }
    if (!typing) opts.fallback(e);
  });
}
