// Full-window viewer/player overlay. One player alive at a time; disposed on every move and on close.
import "./media.css";
import { api, type Entry } from "../api";
import { canPlayAudio, kindOf } from "../kinds";
import { el, errMsg, toast } from "../ui/common";
import { createPlayer, glyphFor, isPdf, type Player } from "./player";
import type { QueueNav, Repeat } from "./controls";
import { glyph } from "./glyphs";

const VIEWABLE = new Set(["video", "audio", "image", "code", "text"]);
const AUTONEXT_KEY = "lumen.viewer.autonext";
const SHUFFLE_KEY = "lumen.viewer.shuffle";
const REPEAT_KEY = "lumen.viewer.repeat";

let active: { close: () => void } | null = null;

function isViewable(e: Entry): boolean {
  return !e.isDir && (VIEWABLE.has(kindOf(e.ext)) || isPdf(e));
}

function loadPref(key: string, fallback: string): string {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function savePref(key: string, v: string): void {
  try { localStorage.setItem(key, v); } catch { /* ignore */ }
}

function loadAutoNext(): boolean {
  try { return localStorage.getItem(AUTONEXT_KEY) !== "0"; } catch { return true; }
}
function saveAutoNext(v: boolean): void {
  try { localStorage.setItem(AUTONEXT_KEY, v ? "1" : "0"); } catch { /* ignore */ }
}

/** Full-window viewer/player over the app. `entries` = the current folder's files (viewer skips non-media), `index` = the one to open. */
export function openViewer(entries: Entry[], index: number): void {
  const clicked = entries[index];
  if (!clicked) return;
  if (!isViewable(clicked)) {
    if (!clicked.isDir) api.openExternal(clicked.path).catch((e) => toast(errMsg(e), "error"));
    return;
  }
  active?.close();

  const list = entries.filter(isViewable);
  let pos = Math.max(0, list.indexOf(clicked));
  let player: Player | null = null;
  let autoNext = loadAutoNext();
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const btn = (label: string | Node, title: string, onClick: () => void, cls = "") => {
    const b = el("button", { class: `lm-vbtn ${cls}`, type: "button", title, "aria-label": title }, label);
    b.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
    return b;
  };

  const nameEl = el("div", { class: "lm-vname" });
  const countEl = el("div", { class: "lm-vcount" });
  const autoBox = el("input", { type: "checkbox" });
  autoBox.checked = autoNext;
  autoBox.addEventListener("change", () => { autoNext = autoBox.checked; saveAutoNext(autoNext); });
  const autoLabel = el("label", { class: "lm-vauto", title: "When a track ends, play the next audio file" }, autoBox, "Autoplay next");

  // Audio queue: shuffle + repeat (off / all / one). Its buttons live in the audio player card.
  let shuffle = loadPref(SHUFFLE_KEY, "0") === "1";
  let repeat: Repeat = (["off", "all", "one"] as const).find((r) => r === loadPref(REPEAT_KEY, "off")) ?? "off";
  const played = new Set<number>();
  /** Positions left via next/auto-advance, so "previous" retraces a shuffled order. */
  const history: number[] = [];
  const isTrack = (i: number) => { const e = list[i]; return !!e && kindOf(e.ext) === "audio" && canPlayAudio(e.ext); };

  function shufflePool(): number[] {
    const pool: number[] = [];
    for (let i = 0; i < list.length; i++) if (isTrack(i) && i !== pos && !played.has(i)) pool.push(i);
    if (!pool.length && repeat === "all") {
      for (let i = 0; i < list.length; i++) if (isTrack(i) && i !== pos) pool.push(i);
      if (!pool.length && isTrack(pos)) pool.push(pos);
    }
    return pool;
  }
  /** Next track index or -1. `pick` = choose randomly when shuffling (false keeps canNext deterministic). */
  function nextIndex(pick: boolean): number {
    if (shuffle) {
      const pool = shufflePool();
      if (!pool.length) return -1;
      return pick ? pool[Math.floor(Math.random() * pool.length)] : pool[0];
    }
    for (let i = pos + 1; i < list.length; i++) if (isTrack(i)) return i;
    if (repeat === "all") for (let i = 0; i <= pos; i++) if (isTrack(i)) return i;
    return -1;
  }
  function prevIndex(): number {
    while (history.length) {
      const h = history[history.length - 1];
      if (h !== pos && isTrack(h)) return h;
      history.pop();
    }
    for (let i = pos - 1; i >= 0; i--) if (isTrack(i)) return i;
    if (repeat === "all") for (let i = list.length - 1; i > pos; i--) if (isTrack(i)) return i;
    return -1;
  }
  function playTrack(i: number) {
    if (i < 0) return;
    if (shuffle && !list.some((_, j) => isTrack(j) && j !== i && !played.has(j))) played.clear();
    if (i !== pos) {
      history.push(pos);
      if (history.length > 200) history.shift();
      pos = i;
    }
    show(true);
  }
  const queue: QueueNav = {
    next: () => playTrack(nextIndex(true)),
    prev: () => {
      const i = prevIndex();
      if (i < 0) return;
      if (history.length && history[history.length - 1] === i) history.pop();
      pos = i;
      show(true);
    },
    canNext: () => nextIndex(false) >= 0,
    canPrev: () => prevIndex() >= 0,
    getShuffle: () => shuffle,
    toggleShuffle: () => {
      shuffle = !shuffle;
      savePref(SHUFFLE_KEY, shuffle ? "1" : "0");
      played.clear();
      played.add(pos);
    },
    getRepeat: () => repeat,
    cycleRepeat: () => {
      repeat = repeat === "off" ? "all" : repeat === "all" ? "one" : "off";
      savePref(REPEAT_KEY, repeat);
    },
  };

  const top = el("div", { class: "lm-vtop" },
    el("div", { class: "lm-vtitle" }, nameEl, countEl),
    autoLabel,
    btn(glyph("external"), "Open with default app", () => current() && api.openExternal(current()!.path).catch((e) => toast(errMsg(e), "error"))),
    btn(glyph("folder"), "Show in folder", () => current() && api.reveal(current()!.path).catch((e) => toast(errMsg(e), "error"))),
    btn(glyph("close"), "Close (Esc)", () => close(), "lm-vclose"),
  );
  const stage = el("div", { class: "lm-vstage" });
  const prevBtn = btn(glyph("chevLeft"), "Previous (PageUp)", () => go(-1), "lm-vnav lm-vprev");
  const nextBtn = btn(glyph("chevRight"), "Next (PageDown)", () => go(1), "lm-vnav lm-vnext");
  const overlay = el("div", { class: "lm-viewer", role: "dialog", "aria-modal": "true", "aria-label": "Viewer", tabindex: "-1" },
    top, el("div", { class: "lm-vmain" }, prevBtn, stage, nextBtn));

  function current(): Entry | undefined { return list[pos]; }

  function show(autoplay = false) {
    if (player) { player.dispose(); player = null; }
    const entry = list[pos];
    nameEl.replaceChildren(glyphFor(entry), ` ${entry.name}`);
    nameEl.title = entry.path;
    countEl.textContent = `${pos + 1} / ${list.length}`;
    prevBtn.disabled = pos <= 0;
    nextBtn.disabled = pos >= list.length - 1;
    const isAudio = kindOf(entry.ext) === "audio";
    autoLabel.hidden = !isAudio;
    overlay.classList.toggle("lm-viewer-audio", isAudio);
    played.add(pos);
    player = createPlayer(entry, {
      mode: "full",
      autoplay,
      onEnded: isAudio ? onTrackEnded : undefined,
      queue: isAudio ? queue : undefined,
    });
    stage.append(player.root);
  }

  function jump(to: number) {
    if (to < 0 || to >= list.length || to === pos) return;
    pos = to;
    history.length = 0;
    show();
  }
  function go(delta: number) { jump(pos + delta); }

  function onTrackEnded() {
    if (repeat === "one") { show(true); return; }
    if (!autoNext && repeat !== "all") return;
    playTrack(nextIndex(true));
  }

  const focusables = () =>
    Array.from(overlay.querySelectorAll<HTMLElement>("button:not([disabled]):not([tabindex='-1']), input, select, [tabindex]:not([tabindex='-1'])"))
      .filter((n) => n.offsetParent !== null || n === document.activeElement);

  function onKey(e: KeyboardEvent) {
    // Keep every key away from the shell while the viewer is open.
    e.stopPropagation();
    if (e.key === "Escape") {
      if (document.fullscreenElement) return; // the browser exits fullscreen first
      if (player?.handleKey(e)) return; // e.g. closes the speed menu
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "Tab") {
      const f = focusables();
      if (!f.length) { e.preventDefault(); overlay.focus(); return; }
      const i = f.indexOf(document.activeElement as HTMLElement);
      const n = e.shiftKey ? (i <= 0 ? f.length - 1 : i - 1) : (i === -1 || i === f.length - 1 ? 0 : i + 1);
      e.preventDefault();
      f[n].focus();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "SELECT" || target.tagName === "INPUT")) {
      if (e.key === " " || e.key.startsWith("Arrow")) return;
    }
    // Sliders (seek/volume) and the speed menu use Home/End themselves.
    if ((e.key === "Home" || e.key === "End") && target?.closest?.(".lm-slider, .lm-menu") && player?.handleKey(e)) return;
    if (e.key === "PageUp") { e.preventDefault(); go(-1); return; }
    if (e.key === "PageDown") { e.preventDefault(); go(1); return; }
    if (player?.kind === "image" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      go(e.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (e.key === "Home") { e.preventDefault(); jump(0); return; }
    if (e.key === "End") { e.preventDefault(); jump(list.length - 1); return; }
    player?.handleKey(e);
  }

  // Backdrop close: both press and release must land on the backdrop itself (not after a drag-pan).
  // The video surface is not backdrop: clicking it toggles playback.
  let downOnBackdrop = false;
  const isBackdrop = (t: EventTarget | null) =>
    t === stage || t === overlay || (player !== null && t === player.root) ||
    (t instanceof HTMLElement && t.classList.contains("lm-vmain"));
  overlay.addEventListener("mousedown", (e) => { downOnBackdrop = isBackdrop(e.target); });
  overlay.addEventListener("click", (e) => {
    if (downOnBackdrop && isBackdrop(e.target)) close();
    downOnBackdrop = false;
  });

  function close() {
    if (!overlay.isConnected) return;
    window.removeEventListener("keydown", onKey, true);
    if (player) { player.dispose(); player = null; }
    if (document.fullscreenElement) document.exitFullscreen().catch(() => { /* ignore */ });
    overlay.remove();
    overlay.replaceChildren();
    if (active === handle) active = null;
    if (prevFocus && prevFocus.isConnected) prevFocus.focus();
  }
  const handle = { close };
  active = handle;

  window.addEventListener("keydown", onKey, true);
  document.body.append(overlay);
  show();
  overlay.focus();
}
