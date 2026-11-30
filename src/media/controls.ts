// Custom media controls shared by the preview pane (compact) and the full viewer, for video and audio.
// Perf rules: no per-frame JS. Progress comes from `timeupdate`, buffered from `progress`, scrubbing from
// pointer events. Every listener uses the player's AbortSignal; destroy() clears timers and exits PiP/fullscreen.
import "./player.css";
import { api, type Entry } from "../api";
import { el } from "../ui/common";
import { formatClock } from "./extras";
import { glyph, type GlyphName } from "./glyphs";

export type Repeat = "off" | "all" | "one";

/** Playlist hooks supplied by the viewer (audio only). */
export interface QueueNav {
  prev(): void;
  next(): void;
  canPrev(): boolean;
  canNext(): boolean;
  getShuffle(): boolean;
  toggleShuffle(): void;
  getRepeat(): Repeat;
  cycleRepeat(): void;
}

export interface ControlsOptions {
  media: HTMLMediaElement;
  entry: Entry;
  mode: "compact" | "full";
  signal: AbortSignal;
  /** Resume chip; placed by the controls. */
  chip: HTMLElement;
  /** Preview pane: poster first, bar hidden until the first play. */
  lite: boolean;
  queue?: QueueNav;
}

export interface Controls {
  /** `.lm-video-wrap` (also the fullscreen target) or `.lm-audio-card`. */
  readonly root: HTMLElement;
  handleKey(e: KeyboardEvent): boolean;
  /** A subtitle track was attached: show the CC button and turn captions on. */
  enableCaptions(): void;
  destroy(): void;
}

export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const IDLE_MS = 2500;
const CLICK_MS = 220;
const FRAME = 1 / 30;

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const fmtRate = (r: number) => `${Math.round(r * 100) / 100}×`;

function hueOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h % 360;
}
function stemOf(name: string): string {
  const d = name.lastIndexOf(".");
  return d > 0 ? name.slice(0, d) : name;
}
function folderOf(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2] : "";
}

function cbtn(cls: string, label: string, g: GlyphName | null, sig: AddEventListenerOptions, onClick: () => void): HTMLButtonElement {
  const b = el("button", { class: `lm-cb ${cls}`, type: "button", title: label, "aria-label": label }, g ? glyph(g) : null);
  b.addEventListener("click", (e) => { e.stopPropagation(); onClick(); }, sig);
  return b;
}
function relabel(b: HTMLElement, label: string): void {
  if (b.title === label) return;
  b.title = label;
  b.setAttribute("aria-label", label);
}

// ---------- slider (seek + volume) ----------

interface Slider {
  readonly el: HTMLElement;
  readonly dragging: boolean;
  set(f: number): void;
  setBuffered(f: number): void;
}

interface SliderHooks {
  input(f: number): void;
  start?(): void;
  end?(f: number): void;
  /** Hover tooltip text for a fraction. */
  tip?(f: number): string;
}

function makeSlider(cls: string, label: string, sig: AddEventListenerOptions, h: SliderHooks): Slider {
  const tip = h.tip ? el("div", { class: "lm-sl-tip", "aria-hidden": "true" }) : null;
  const root = el("div", { class: `lm-slider ${cls}`, role: "slider", tabindex: "0", "aria-label": label, "aria-valuemin": "0" },
    el("div", { class: "lm-sl-track" }, el("div", { class: "lm-sl-buf" }), el("div", { class: "lm-sl-hov" }), el("div", { class: "lm-sl-fill" })),
    el("div", { class: "lm-sl-thumb" }),
    tip);
  let rect: DOMRect | null = null;
  let drag = -1;
  let lastF = 0;
  let lastP = -1;
  const frac = (x: number) => {
    rect ??= root.getBoundingClientRect();
    return rect.width > 0 ? clamp((x - rect.left) / rect.width) : 0;
  };
  const set = (f: number) => {
    const p = Math.round(f * 10000) / 10000;
    if (p === lastP) return;
    lastP = p;
    root.style.setProperty("--p", String(p));
  };
  const showTip = (f: number) => {
    root.style.setProperty("--h", String(f));
    if (!tip || !rect) return;
    tip.textContent = h.tip!(f);
    const w = rect.width, tw = tip.offsetWidth;
    tip.style.transform = `translateX(${Math.round(clamp(f * w - tw / 2, 0, Math.max(0, w - tw)))}px)`;
  };
  root.addEventListener("pointerenter", () => { rect = root.getBoundingClientRect(); }, sig);
  root.addEventListener("pointermove", (e) => {
    const f = frac(e.clientX);
    showTip(f);
    if (e.pointerId === drag) { lastF = f; set(f); h.input(f); }
  }, sig);
  root.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    root.focus({ preventScroll: true });
    rect = root.getBoundingClientRect();
    drag = e.pointerId;
    root.setPointerCapture(e.pointerId);
    root.classList.add("lm-dragging");
    h.start?.();
    const f = frac(e.clientX);
    lastF = f;
    set(f);
    showTip(f);
    h.input(f);
  }, sig);
  const end = (e: PointerEvent) => {
    if (e.pointerId !== drag) return;
    drag = -1;
    root.classList.remove("lm-dragging");
    if (e.type === "pointerup") lastF = frac(e.clientX);
    h.end?.(lastF);
  };
  root.addEventListener("pointerup", end, sig);
  root.addEventListener("pointercancel", end, sig);
  root.addEventListener("lostpointercapture", end, sig);
  // A drag that ends on the slider must not reach the viewer's backdrop/click handlers.
  root.addEventListener("click", (e) => e.stopPropagation(), sig);
  return {
    el: root,
    get dragging() { return drag !== -1; },
    set,
    setBuffered: (f) => root.style.setProperty("--b", String(Math.round(f * 1000) / 1000)),
  };
}

// ---------- controls ----------

export function createControls(o: ControlsOptions): Controls {
  const m = o.media;
  const video = m instanceof HTMLVideoElement ? m : null;
  const compact = o.mode === "compact";
  const sig: AddEventListenerOptions = { signal: o.signal };
  const q = o.queue;
  let destroyed = false;

  const host = el("div", { class: video ? "lm-video-wrap lm-pl lm-paused" : "lm-audio-card lm-pl lm-paused" });
  if (o.lite) host.classList.add("lm-fresh");
  if (video) host.tabIndex = -1;

  const dur = () => (Number.isFinite(m.duration) ? m.duration : 0);
  const play = () => { m.play().catch(() => { /* blocked or failed: the error listener handles failures */ }); };
  const togglePlay = () => { if (m.paused || m.ended) play(); else m.pause(); };

  // ---- auto-hide (video) ----
  let lastMove = 0;
  let idleTimer: number | undefined;
  let menuOpen = false;
  let ctrls: HTMLElement | null = null;
  const setIdle = (v: boolean) => { if (host.classList.contains("lm-idle") !== v) host.classList.toggle("lm-idle", v); };
  const canHide = () => !!video && !m.paused && !seek.dragging && !menuOpen && !(ctrls?.matches(":hover"));
  const idleCheck = () => {
    idleTimer = undefined;
    if (destroyed) return;
    const left = IDLE_MS - (performance.now() - lastMove);
    if (left > 40) { idleTimer = window.setTimeout(idleCheck, left); return; }
    if (canHide()) setIdle(true);
  };
  const poke = () => {
    if (!video || destroyed) return;
    lastMove = performance.now();
    setIdle(false);
    if (idleTimer === undefined && !m.paused) idleTimer = window.setTimeout(idleCheck, IDLE_MS);
  };
  const stopIdle = () => { clearTimeout(idleTimer); idleTimer = undefined; setIdle(false); };

  // ---- OSD (video, keyboard feedback) ----
  const osd = video ? el("div", { class: "lm-osd", "aria-hidden": "true" }) : null;
  let osdTimer: number | undefined;
  const flashOsd = (text: string) => {
    if (!osd) return;
    osd.textContent = text;
    osd.classList.add("lm-show");
    clearTimeout(osdTimer);
    osdTimer = window.setTimeout(() => osd.classList.remove("lm-show"), 750);
  };

  // ---- time + seek ----
  const curEl = el("span", { class: "lm-time-cur" }, "0:00");
  const durEl = el("span", { class: "lm-time-dur" }, video ? "0:00" : "-0:00");
  let shownSec = -1;
  const renderTime = (t: number) => {
    const s = Math.floor(t);
    if (s === shownSec) return;
    shownSec = s;
    const d = dur();
    curEl.textContent = formatClock(t);
    if (!video) durEl.textContent = `-${formatClock(Math.max(0, d - s))}`;
    seek.el.setAttribute("aria-valuenow", String(s));
    seek.el.setAttribute("aria-valuetext", `${formatClock(t)} of ${formatClock(d)}`);
  };

  let scrubWasPlaying = false;
  let pendingSeek = -1;
  const seekTo = (t: number) => {
    if (m.seeking) { pendingSeek = t; return; }
    pendingSeek = -1;
    m.currentTime = t;
  };
  const seek: Slider = makeSlider("lm-seek", "Seek", sig, {
    start() {
      scrubWasPlaying = !m.paused && !m.ended;
      host.classList.add("lm-scrubbing");
      if (scrubWasPlaying) m.pause();
    },
    input(f) {
      const d = dur();
      if (!d) return;
      renderTime(f * d);
      seekTo(f * d);
    },
    end(f) {
      host.classList.remove("lm-scrubbing");
      const d = dur();
      if (d) { pendingSeek = -1; m.currentTime = f * d; }
      if (scrubWasPlaying) play();
      scrubWasPlaying = false;
      poke();
    },
    tip: (f) => formatClock(f * dur()),
  });
  seek.el.setAttribute("aria-valuemax", "0");

  const syncProgress = () => {
    if (seek.dragging) return;
    const d = dur();
    seek.set(d ? clamp(m.currentTime / d) : 0);
    renderTime(m.currentTime);
  };
  const syncBuffered = () => {
    const d = dur();
    if (!d) return;
    const b = m.buffered;
    let end = 0;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= m.currentTime + 1) end = Math.max(end, b.end(i));
    seek.setBuffered(clamp(end / d));
  };

  // ---- play buttons ----
  const playBtn = cbtn(video ? "lm-cb-play" : "lm-cb-play lm-round", "Play (K)", "playPause", sig, togglePlay);
  const bigPlay = video ? el("button", { class: "lm-bigplay", type: "button", tabindex: "-1", "aria-label": "Play" }, glyph("playPause")) : null;
  bigPlay?.addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); }, sig);

  const syncPlay = () => {
    const playing = !m.paused;
    host.classList.toggle("lm-playing", playing);
    host.classList.toggle("lm-paused", !playing);
    relabel(playBtn, playing ? "Pause (K)" : "Play (K)");
    bigPlay?.setAttribute("aria-label", playing ? "Pause" : "Play");
  };

  // ---- volume ----
  const setVolume = (v: number) => {
    v = clamp(Math.round(v * 100) / 100);
    m.volume = v;
    m.muted = v === 0;
  };
  const toggleMute = () => {
    if (m.muted || m.volume === 0) {
      if (m.volume === 0) m.volume = 0.5;
      m.muted = false;
    } else {
      m.muted = true;
    }
  };
  const volBtn = cbtn("lm-cb-vol", "Mute (M)", "volume", sig, toggleMute);
  const withSlider = !(video && compact);
  const vol = withSlider ? makeSlider("lm-volume", "Volume", sig, { input: (f) => setVolume(f) }) : null;
  vol?.el.setAttribute("aria-valuemax", "100");
  const syncVolume = () => {
    const v = m.muted ? 0 : m.volume;
    volBtn.dataset.vol = v === 0 ? "mute" : v < 0.5 ? "lo" : "hi";
    relabel(volBtn, v === 0 ? "Unmute (M)" : "Mute (M)");
    if (vol) {
      vol.set(v);
      vol.el.setAttribute("aria-valuenow", String(Math.round(v * 100)));
      vol.el.setAttribute("aria-valuetext", `${Math.round(v * 100)}%`);
    }
  };
  const volGroup = el("div", { class: "lm-vol" }, volBtn, vol?.el);
  const nudgeVolume = (d: number) => {
    if (d < 0 && m.muted) { flashOsd("Muted"); return; }
    setVolume(m.volume + d);
    flashOsd(m.muted ? "Muted" : `Volume ${Math.round(m.volume * 100)}%`);
  };

  // ---- speed menu ----
  let speedWrap: HTMLElement | null = null;
  let speedBtn: HTMLButtonElement | null = null;
  let menu: HTMLElement | null = null;
  const items: HTMLButtonElement[] = [];
  const closeMenu = (refocus: boolean) => {
    if (!menu || !menuOpen) return;
    menuOpen = false;
    menu.hidden = true;
    speedBtn!.setAttribute("aria-expanded", "false");
    host.classList.remove("lm-menu-open");
    if (refocus) speedBtn!.focus();
    poke();
  };
  const openMenu = () => {
    if (!menu) return;
    menuOpen = true;
    menu.hidden = false;
    speedBtn!.setAttribute("aria-expanded", "true");
    host.classList.add("lm-menu-open");
    stopIdle();
    (items.find((i) => i.getAttribute("aria-checked") === "true") ?? items[2]).focus();
  };
  const withSpeed = !compact;
  if (withSpeed) {
    speedBtn = el("button", {
      class: "lm-cb lm-cb-speed", type: "button", title: "Playback speed (< >)", "aria-label": "Playback speed",
      "aria-haspopup": "menu", "aria-expanded": "false",
    }, fmtRate(m.playbackRate));
    menu = el("div", { class: "lm-menu", role: "menu", "aria-label": "Playback speed" }, el("div", { class: "lm-menu-title" }, "Playback speed"));
    menu.hidden = true;
    for (const s of SPEEDS) {
      const it = el("button", { class: "lm-menu-item", type: "button", role: "menuitemradio", "aria-checked": "false" }, s === 1 ? "Normal" : fmtRate(s));
      it.addEventListener("click", (e) => { e.stopPropagation(); m.playbackRate = s; closeMenu(true); }, sig);
      items.push(it);
      menu.append(it);
    }
    speedBtn.addEventListener("click", (e) => { e.stopPropagation(); if (menuOpen) closeMenu(true); else openMenu(); }, sig);
    speedWrap = el("div", { class: "lm-speed-wrap" }, speedBtn, menu);
    speedWrap.addEventListener("focusout", (e) => {
      if (!speedWrap!.contains(e.relatedTarget as Node | null) && e.relatedTarget) closeMenu(false);
    }, sig);
    document.addEventListener("pointerdown", (e) => {
      if (menuOpen && !speedWrap!.contains(e.target as Node)) closeMenu(false);
    }, { ...sig, capture: true });
  }
  const syncRate = () => {
    if (speedBtn) speedBtn.textContent = fmtRate(m.playbackRate);
    for (let i = 0; i < items.length; i++) items[i].setAttribute("aria-checked", String(SPEEDS[i] === m.playbackRate));
  };
  const stepRate = (dir: number) => {
    const i = SPEEDS.findIndex((s) => s >= m.playbackRate - 0.001);
    const n = clamp((i < 0 ? 2 : i) + dir, 0, SPEEDS.length - 1);
    m.playbackRate = SPEEDS[n];
    flashOsd(fmtRate(SPEEDS[n]));
  };

  // ---- captions ----
  const ccBtn = cbtn("lm-cb-cc", "Subtitles (C)", "cc", sig, () => setCc(m.textTracks[0]?.mode !== "showing"));
  ccBtn.hidden = true;
  ccBtn.setAttribute("aria-pressed", "false");
  const setCc = (on: boolean) => {
    const tt = m.textTracks[0];
    if (!tt) return;
    tt.mode = on ? "showing" : "hidden";
    ccBtn.setAttribute("aria-pressed", String(on));
    ccBtn.classList.toggle("lm-on", on);
  };

  // ---- skip ----
  const skip = (d: number) => {
    const D = dur();
    m.currentTime = clamp(m.currentTime + d, 0, D || Number.MAX_SAFE_INTEGER);
    flashOsd(`${d > 0 ? "+" : "−"}${Math.abs(d)} s`);
  };
  const back10 = cbtn("lm-cb-skip", "Back 10 s (J)", "back10", sig, () => skip(-10));
  const fwd10 = cbtn("lm-cb-skip", "Forward 10 s (L)", "fwd10", sig, () => skip(10));

  // ---- fullscreen + PiP (video) ----
  const isFs = () => !!document.fullscreenElement && document.fullscreenElement === host;
  const toggleFs = () => {
    if (!video) return;
    if (isFs()) { document.exitFullscreen().catch(() => { /* ignore */ }); return; }
    host.requestFullscreen().then(() => {
      if (!host.contains(document.activeElement)) host.focus({ preventScroll: true });
    }).catch(() => { /* ignore */ });
  };
  const fsBtn = video ? cbtn("lm-cb-fs", "Full screen (F)", "fullscreen", sig, toggleFs) : null;
  const pipOk = !!video && !compact && document.pictureInPictureEnabled && !video.disablePictureInPicture;
  const togglePip = () => {
    if (!video) return;
    if (document.pictureInPictureElement === video) document.exitPictureInPicture().catch(() => { /* ignore */ });
    else video.requestPictureInPicture().catch(() => { /* not ready / not allowed */ });
  };
  const pipBtn = pipOk ? cbtn("lm-cb-pip", "Picture in picture (I)", "pip", sig, togglePip) : null;

  // ---- queue (viewer audio) ----
  let syncQueue = () => { /* none */ };
  const goPrev = () => {
    if (!q) return;
    if (m.currentTime > 3 || !q.canPrev()) m.currentTime = 0;
    else q.prev();
  };
  const goNext = () => { if (q && q.canNext()) q.next(); };

  // ---------- layout ----------
  const chip = o.chip;
  if (video) {
    const spinner = el("div", { class: "lm-spinner", "aria-hidden": "true" });
    const time = el("span", { class: "lm-time" }, curEl, el("span", { class: "lm-time-sep" }, " / "), durEl);
    const left = compact
      ? el("div", { class: "lm-cgroup" }, playBtn, time)
      : el("div", { class: "lm-cgroup" }, playBtn, back10, fwd10, volGroup, time);
    const right = compact
      ? el("div", { class: "lm-cgroup" }, ccBtn, volGroup, fsBtn)
      : el("div", { class: "lm-cgroup" }, ccBtn, speedWrap, pipBtn, fsBtn);
    ctrls = el("div", { class: "lm-ctrls" }, seek.el, el("div", { class: "lm-crow" }, left, right));
    ctrls.addEventListener("click", (e) => e.stopPropagation(), sig);
    ctrls.addEventListener("dblclick", (e) => e.stopPropagation(), sig);
    host.append(m, spinner, bigPlay!, osd!, chip, ctrls);

    // Click toggles play (delayed so a double-click can go fullscreen instead).
    let clickTimer: number | undefined;
    m.addEventListener("click", () => {
      if (clickTimer !== undefined) return;
      clickTimer = window.setTimeout(() => { clickTimer = undefined; if (!destroyed) togglePlay(); }, CLICK_MS);
    }, sig);
    m.addEventListener("dblclick", (e) => {
      e.preventDefault();
      clearTimeout(clickTimer);
      clickTimer = undefined;
      toggleFs();
    }, sig);
    o.signal.addEventListener("abort", () => clearTimeout(clickTimer));

    host.addEventListener("pointermove", poke, sig);
    host.addEventListener("pointerdown", poke, sig);
    host.addEventListener("focusin", poke, sig);
    host.addEventListener("pointerleave", () => { if (canHide()) { clearTimeout(idleTimer); idleTimer = undefined; setIdle(true); } }, sig);
    document.addEventListener("fullscreenchange", () => {
      const on = isFs();
      host.classList.toggle("lm-fs", on);
      if (fsBtn) relabel(fsBtn, on ? "Exit full screen (F)" : "Full screen (F)");
      poke();
    }, sig);
    if (pipBtn) {
      m.addEventListener("enterpictureinpicture", () => { host.classList.add("lm-in-pip"); pipBtn.classList.add("lm-on"); }, sig);
      m.addEventListener("leavepictureinpicture", () => { host.classList.remove("lm-in-pip"); pipBtn.classList.remove("lm-on"); }, sig);
    }
    m.addEventListener("loadedmetadata", () => {
      if (compact && video.videoWidth && video.videoHeight) host.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
    }, sig);

    const loading = (v: boolean) => () => { if (host.classList.contains("lm-loading") !== v) host.classList.toggle("lm-loading", v); };
    for (const ev of ["waiting", "seeking"]) m.addEventListener(ev, loading(true), sig);
    for (const ev of ["playing", "canplay", "seeked", "pause", "emptied", "error"]) m.addEventListener(ev, loading(false), sig);
  } else {
    const entry = o.entry;
    host.style.setProperty("--hue", String(hueOf(entry.name)));
    const art = el("div", { class: "lm-art" });
    const artImg = el("img", { class: "lm-art-img", alt: "", decoding: "async", draggable: "false" });
    const bg = !compact ? el("div", { class: "lm-audio-bg", "aria-hidden": "true" }) : null;
    artImg.addEventListener("error", () => {
      if (destroyed) return;
      artImg.removeAttribute("src");
      art.replaceChildren(el("div", { class: "lm-art-gen" }, glyph("note")));
      art.classList.add("lm-ready");
    }, { ...sig, once: true });
    artImg.addEventListener("load", () => {
      if (destroyed) return;
      art.classList.add("lm-ready");
      if (bg) {
        const b = el("img", { alt: "", decoding: "async", draggable: "false" });
        b.src = artImg.src; // same URL: served from cache
        bg.append(b);
        bg.classList.add("lm-has-art");
      }
    }, { ...sig, once: true });
    art.append(artImg);
    artImg.src = api.thumbUrl(entry.path, 512, entry.modified);

    const eq = el("span", { class: "lm-eq", "aria-hidden": "true" }, el("i"), el("i"), el("i"), el("i"));
    const sub = el("div", { class: "lm-audio-sub" });
    const syncSub = () => {
      const d = dur();
      sub.textContent = [folderOf(entry.path), entry.ext.toUpperCase(), d ? formatClock(d) : ""].filter(Boolean).join(" · ");
    };
    syncSub();
    m.addEventListener("durationchange", syncSub, sig);

    const transport = el("div", { class: "lm-transport" });
    if (q && !compact) {
      const shuffleBtn = cbtn("lm-cb-toggle", "Shuffle", "shuffle", sig, () => { q.toggleShuffle(); syncQueue(); });
      const repeatBtn = cbtn("lm-cb-toggle lm-cb-repeat", "Repeat", "repeat", sig, () => { q.cycleRepeat(); syncQueue(); });
      const prevBtn = cbtn("lm-cb-skip lm-cb-track", "Previous (Shift+P)", "prev", sig, goPrev);
      const nextBtn = cbtn("lm-cb-skip lm-cb-track", "Next (Shift+N)", "next", sig, goNext);
      syncQueue = () => {
        const sh = q.getShuffle(), rp = q.getRepeat();
        shuffleBtn.setAttribute("aria-pressed", String(sh));
        relabel(shuffleBtn, sh ? "Shuffle: on" : "Shuffle: off");
        repeatBtn.setAttribute("aria-pressed", String(rp !== "off"));
        repeatBtn.dataset.mode = rp;
        relabel(repeatBtn, `Repeat: ${rp === "off" ? "off" : rp === "all" ? "all" : "this track"}`);
        nextBtn.disabled = !q.canNext();
      };
      transport.append(shuffleBtn, prevBtn, playBtn, nextBtn, repeatBtn);
    } else {
      transport.append(back10, playBtn, fwd10);
    }

    const bottom = el("div", { class: "lm-audio-bottom" }, volGroup, speedWrap);
    host.append(
      ...(bg ? [bg] : []),
      art,
      el("div", { class: "lm-audio-info" },
        el("div", { class: "lm-audio-title", title: entry.name }, el("span", { class: "lm-audio-tname" }, stemOf(entry.name)), eq),
        sub),
      chip,
      el("div", { class: "lm-audio-seek" }, seek.el, el("div", { class: "lm-audio-times" }, curEl, durEl)),
      transport,
      bottom,
      m,
    );
  }

  // ---------- media events ----------
  m.addEventListener("timeupdate", syncProgress, sig);
  const syncDuration = () => {
    const d = dur();
    seek.el.setAttribute("aria-valuemax", String(Math.floor(d)));
    if (video) durEl.textContent = formatClock(d);
    shownSec = -1;
    syncProgress();
    syncBuffered();
  };
  m.addEventListener("durationchange", syncDuration, sig);
  m.addEventListener("loadedmetadata", syncDuration, sig);
  m.addEventListener("progress", syncBuffered, sig);
  m.addEventListener("seeked", () => {
    if (pendingSeek >= 0 && seek.dragging) { const t = pendingSeek; pendingSeek = -1; m.currentTime = t; }
    syncProgress();
    syncBuffered();
  }, sig);
  m.addEventListener("play", () => { host.classList.remove("lm-fresh"); syncPlay(); poke(); }, sig);
  m.addEventListener("pause", () => { syncPlay(); stopIdle(); }, sig);
  m.addEventListener("ended", () => { syncPlay(); stopIdle(); }, sig);
  m.addEventListener("volumechange", syncVolume, sig);
  m.addEventListener("ratechange", syncRate, sig);
  syncPlay();
  syncVolume();
  syncRate();
  syncQueue();

  // ---------- keyboard ----------
  const consume = (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    poke();
    return true;
  };

  const handleKey = (e: KeyboardEvent): boolean => {
    if (destroyed || e.ctrlKey || e.altKey || e.metaKey) return false;
    const target = e.target;

    if (menuOpen) {
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      switch (e.key) {
        case "ArrowDown": items[(i + 1) % items.length].focus(); break;
        case "ArrowUp": items[(i - 1 + items.length) % items.length].focus(); break;
        case "Home": items[0].focus(); break;
        case "End": items[items.length - 1].focus(); break;
        case "Escape": closeMenu(true); break;
        case "Enter": case " ": (i >= 0 ? items[i] : items[2]).click(); break;
        default: return false;
      }
      return consume(e);
    }

    if (vol && target === vol.el) {
      const v = m.muted ? 0 : m.volume;
      switch (e.key) {
        case "ArrowRight": case "ArrowUp": setVolume(v + 0.05); break;
        case "ArrowLeft": case "ArrowDown": setVolume(v - 0.05); break;
        case "Home": setVolume(0); break;
        case "End": setVolume(1); break;
        default: break;
      }
      if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") return consume(e);
    }
    if (target === seek.el && (e.key === "Home" || e.key === "End")) {
      const d = dur();
      if (d) m.currentTime = e.key === "Home" ? 0 : Math.max(0, d - 0.05);
      return consume(e);
    }

    switch (e.key) {
      case " ": case "Spacebar": case "k": case "K": togglePlay(); break;
      case "ArrowLeft": skip(-5); break;
      case "ArrowRight": skip(5); break;
      case "j": case "J": skip(-10); break;
      case "l": case "L": skip(10); break;
      case "ArrowUp": nudgeVolume(0.1); break;
      case "ArrowDown": nudgeVolume(-0.1); break;
      case "m": case "M": toggleMute(); flashOsd(m.muted ? "Muted" : `Volume ${Math.round(m.volume * 100)}%`); break;
      case "c": case "C":
        if (!m.textTracks.length || ccBtn.hidden) return false;
        setCc(m.textTracks[0].mode !== "showing");
        flashOsd(m.textTracks[0].mode === "showing" ? "Subtitles on" : "Subtitles off");
        break;
      case "f": case "F":
        if (!video) return false;
        toggleFs();
        break;
      case "i": case "I":
        if (!pipOk) return false;
        togglePip();
        break;
      case ",": case ".":
        if (!video || !m.paused) return false;
        m.currentTime = clamp(m.currentTime + (e.key === "," ? -FRAME : FRAME), 0, dur() || Number.MAX_SAFE_INTEGER);
        break;
      case "<": stepRate(-1); break;
      case ">": stepRate(1); break;
      case "N":
        if (!q || !e.shiftKey) return false;
        goNext();
        break;
      case "P":
        if (!q || !e.shiftKey) return false;
        goPrev();
        break;
      default: return false;
    }
    return consume(e);
  };

  return {
    root: host,
    handleKey,
    enableCaptions() {
      if (destroyed) return;
      ccBtn.hidden = false;
      setCc(true);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(idleTimer);
      clearTimeout(osdTimer);
      if (video && document.pictureInPictureElement === video) document.exitPictureInPicture().catch(() => { /* ignore */ });
      const fs = document.fullscreenElement;
      if (fs && (fs === host || host.contains(fs))) document.exitFullscreen().catch(() => { /* ignore */ });
      host.querySelectorAll("img").forEach((i) => i.removeAttribute("src"));
    },
  };
}
