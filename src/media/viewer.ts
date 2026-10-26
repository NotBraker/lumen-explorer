// Full-window viewer/player overlay. One player alive at a time; disposed on every move and on close.
import "./media.css";
import { api, type Entry } from "../api";
import { canPlayAudio, kindOf } from "../kinds";
import { el, errMsg, toast } from "../ui/common";
import { createPlayer, glyphFor, isPdf, type Player } from "./player";

const VIEWABLE = new Set(["video", "audio", "image", "code", "text"]);
const AUTONEXT_KEY = "lumen.viewer.autonext";
const SHUFFLE_KEY = "lumen.viewer.shuffle";
const REPEAT_KEY = "lumen.viewer.repeat";
type Repeat = "off" | "all" | "one";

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

  const btn = (label: string, title: string, onClick: () => void, cls = "") => {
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

  // Audio queue: shuffle + repeat (off / all / one).
  let shuffle = loadPref(SHUFFLE_KEY, "0") === "1";
  let repeat: Repeat = (["off", "all", "one"] as const).find((r) => r === loadPref(REPEAT_KEY, "off")) ?? "off";
  const played = new Set<number>();
  const shuffleBtn = btn("🔀", "Shuffle", () => {
    shuffle = !shuffle;
    savePref(SHUFFLE_KEY, shuffle ? "1" : "0");
    played.clear();
    played.add(pos);
    syncQueue();
  }, "lm-vtoggle");
  const repeatBtn = btn("🔁", "Repeat: off", () => {
    repeat = repeat === "off" ? "all" : repeat === "all" ? "one" : "off";
    savePref(REPEAT_KEY, repeat);
    syncQueue();
  }, "lm-vtoggle");
  function syncQueue() {
    shuffleBtn.setAttribute("aria-pressed", String(shuffle));
    shuffleBtn.title = shuffle ? "Shuffle: on" : "Shuffle: off";
    repeatBtn.setAttribute("aria-pressed", String(repeat !== "off"));
    repeatBtn.textContent = repeat === "one" ? "🔂" : "🔁";
    repeatBtn.title = `Repeat: ${repeat === "off" ? "off" : repeat === "all" ? "all" : "this track"}`;
    repeatBtn.setAttribute("aria-label", repeatBtn.title);
    shuffleBtn.setAttribute("aria-label", shuffleBtn.title);
  }
  syncQueue();

  const top = el("div", { class: "lm-vtop" },
    el("div", { class: "lm-vtitle" }, nameEl, countEl),
    shuffleBtn,
    repeatBtn,
    autoLabel,
    btn("↗", "Open with default app", () => current() && api.openExternal(current()!.path).catch((e) => toast(errMsg(e), "error"))),
    btn("📂", "Show in folder", () => current() && api.reveal(current()!.path).catch((e) => toast(errMsg(e), "error"))),
    btn("✕", "Close (Esc)", () => close(), "lm-vclose"),
  );
  const stage = el("div", { class: "lm-vstage" });
  const prevBtn = btn("‹", "Previous (PageUp)", () => go(-1), "lm-vnav lm-vprev");
  const nextBtn = btn("›", "Next (PageDown)", () => go(1), "lm-vnav lm-vnext");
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
    shuffleBtn.hidden = !isAudio;
    repeatBtn.hidden = !isAudio;
    played.add(pos);
    player = createPlayer(entry, {
      mode: "full",
      autoplay,
      onEnded: isAudio ? onTrackEnded : undefined,
    });
    stage.append(player.root);
  }

  function go(delta: number) {
    const next = pos + delta;
    if (next < 0 || next >= list.length) return;
    pos = next;
    show();
  }

  function onTrackEnded() {
    if (repeat === "one") { show(true); return; }
    if (!autoNext && repeat !== "all") return;
    const playable = (i: number) => { const e = list[i]; return !!e && kindOf(e.ext) === "audio" && canPlayAudio(e.ext); };
    if (shuffle) {
      let pool: number[] = [];
      for (let i = 0; i < list.length; i++) if (playable(i) && i !== pos && !played.has(i)) pool.push(i);
      if (!pool.length && repeat === "all") {
        played.clear();
        for (let i = 0; i < list.length; i++) if (playable(i) && i !== pos) pool.push(i);
        if (!pool.length && playable(pos)) pool = [pos];
      }
      if (!pool.length) return;
      pos = pool[Math.floor(Math.random() * pool.length)];
      show(true);
      return;
    }
    for (let i = pos + 1; i < list.length; i++) if (playable(i)) { pos = i; show(true); return; }
    if (repeat === "all") {
      for (let i = 0; i <= pos; i++) if (playable(i)) { pos = i; show(true); return; }
    }
  }

  const focusables = () =>
    Array.from(overlay.querySelectorAll<HTMLElement>("button:not([disabled]), input, select, [tabindex]:not([tabindex='-1']), video, audio"))
      .filter((n) => n.offsetParent !== null || n === document.activeElement);

  function onKey(e: KeyboardEvent) {
    // Keep every key away from the shell while the viewer is open.
    e.stopPropagation();
    if (e.key === "Escape") {
      if (document.fullscreenElement) return; // the browser exits fullscreen first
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
    if (e.key === "PageUp") { e.preventDefault(); go(-1); return; }
    if (e.key === "PageDown") { e.preventDefault(); go(1); return; }
    if (player?.kind === "image" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      go(e.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (e.key === "Home") { e.preventDefault(); if (pos !== 0) { pos = 0; show(); } return; }
    if (e.key === "End") { e.preventDefault(); if (pos !== list.length - 1) { pos = list.length - 1; show(); } return; }
    player?.handleKey(e);
  }

  // Backdrop close: both press and release must land on the backdrop itself (not after a drag-pan).
  let downOnBackdrop = false;
  const isBackdrop = (t: EventTarget | null) =>
    t === stage || t === overlay || (player !== null && t === player.root) ||
    (t instanceof HTMLElement && (t.classList.contains("lm-vmain") || t.classList.contains("lm-video-wrap")));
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
