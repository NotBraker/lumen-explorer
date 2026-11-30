// Shared media/file player used by the preview pane and the full viewer.
// Memory rule: exactly one media element per player, released in dispose().
import "./media.css";
import { createControls, type Controls, type QueueNav } from "./controls";
import { api, type Entry } from "../api";
import { canPlayAudio, canPlayVideo, canViewImage, canViewText, kindOf, type Kind } from "../kinds";
import { el, errMsg, formatDate, formatSize } from "../ui/common";
import { entryIcon } from "../ui/icons";
import { clearResume, findSubtitles, formatClock, getResume, RESUME_MIN_DURATION, setResume } from "./extras";

export type PlayerMode = "compact" | "full";

export interface PlayerOptions {
  mode: PlayerMode;
  /** Start playback once ready (used by the viewer's audio playlist). Never used by the preview. */
  autoplay?: boolean;
  /** Attach the keyboard handler to the player root (preview). The viewer forwards keys itself. */
  ownKeys?: boolean;
  /** Fired when a video/audio track ends. */
  onEnded?: () => void;
  /** Preview-pane mode: video gets a thumbnail poster + preload="none" until played; images load a thumbnail first. */
  lite?: boolean;
  /** Viewer playlist hooks (prev/next, shuffle, repeat) for the audio player. */
  queue?: QueueNav;
}

/** PDFs render in WebView2's built-in viewer via an iframe. */
export const isPdf = (e: Entry) => !e.isDir && e.ext === "pdf";
const PDF_TIMEOUT_MS = 5000;

export interface Player {
  readonly root: HTMLElement;
  readonly kind: Kind;
  /** Handle a key for this player; returns true when consumed (and preventDefault was called). */
  handleKey(e: KeyboardEvent): boolean;
  dispose(): void;
}

const VOL_KEY = "lumen.media.volume";
const MUTE_KEY = "lumen.media.muted";
const RATE_KEY = "lumen.media.rate";

function loadRate(): number {
  try {
    const v = parseFloat(localStorage.getItem(RATE_KEY) ?? "");
    return Number.isFinite(v) && v >= 0.25 && v <= 4 ? v : 1;
  } catch {
    return 1;
  }
}

function saveRate(r: number): void {
  try { localStorage.setItem(RATE_KEY, String(r)); } catch { /* storage unavailable */ }
}

function loadVolume(): { volume: number; muted: boolean } {
  try {
    const v = parseFloat(localStorage.getItem(VOL_KEY) ?? "");
    return { volume: Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1, muted: localStorage.getItem(MUTE_KEY) === "1" };
  } catch {
    return { volume: 1, muted: false };
  }
}

function saveVolume(m: HTMLMediaElement): void {
  try {
    localStorage.setItem(VOL_KEY, String(m.volume));
    localStorage.setItem(MUTE_KEY, m.muted ? "1" : "0");
  } catch { /* storage unavailable */ }
}

/** Fully release a media element's decoder and network stream. */
export function releaseMedia(m: HTMLMediaElement): void {
  try { m.pause(); } catch { /* ignore */ }
  m.removeAttribute("src");
  try { m.load(); } catch { /* ignore */ }
}

export function glyphFor(entry: Entry, px = 16): HTMLElement | SVGSVGElement {
  return entryIcon(entry, px);
}

function isEditable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable;
}

/** Info card for anything we don't render inline. */
export function infoCard(entry: Entry, opts: { message?: string; button?: string } = {}): HTMLElement {
  const kind = kindOf(entry.ext, entry.isDir);
  const rows: [string, string][] = [
    ["Kind", entry.isDir ? "Folder" : `${entry.ext ? entry.ext.toUpperCase() + " · " : ""}${kind}`],
  ];
  if (!entry.isDir) rows.push(["Size", formatSize(entry.size)]);
  if (entry.modified) rows.push(["Modified", formatDate(entry.modified)]);
  rows.push(["Path", entry.path]);
  const btn = el("button", { class: "lm-btn lm-btn-primary", type: "button" }, opts.button ?? "Open");
  btn.addEventListener("click", () => {
    api.openExternal(entry.path).catch((e) => console.warn("openExternal failed", errMsg(e)));
  });
  return el("div", { class: "lm-card" },
    el("div", { class: "lm-card-glyph" }, glyphFor(entry, 64)),
    el("div", { class: "lm-card-name", title: entry.name }, entry.name),
    opts.message ? el("div", { class: "lm-card-msg" }, opts.message) : null,
    el("dl", { class: "lm-meta" }, ...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", { title: v }, v)])),
    btn,
  );
}

function fallbackCard(entry: Entry): HTMLElement {
  return infoCard(entry, { message: "This format can't play inside the app.", button: "Open in default player" });
}

export function createPlayer(entry: Entry, opts: PlayerOptions): Player {
  const kind = kindOf(entry.ext, entry.isDir);
  const root = el("div", { class: `lm-player lm-player-${opts.mode} lm-kind-${kind}` });
  const ac = new AbortController();
  const sig = { signal: ac.signal };
  let disposed = false;
  let media: HTMLMediaElement | null = null;
  let keyHandler: (e: KeyboardEvent) => boolean = () => false;
  let subUrl: string | null = null;
  let frame: HTMLIFrameElement | null = null;
  let pdfTimer: number | undefined;
  let chipTimer: number | undefined;
  let controls: Controls | null = null;
  /** Persist the resume position (set up for long media). */
  let saveResume: () => void = () => { /* none */ };

  const showFallback = () => {
    if (disposed) return;
    if (controls) { controls.destroy(); controls = null; }
    clearTimeout(chipTimer);
    if (media) { releaseMedia(media); media = null; }
    saveResume = () => { /* none */ };
    keyHandler = () => false;
    root.replaceChildren(fallbackCard(entry));
    root.classList.add("lm-player-fallback");
  };

  if (!entry.isDir && (kind === "video" || kind === "audio")) {
    const playable = kind === "video" ? canPlayVideo(entry.ext) : canPlayAudio(entry.ext);
    if (!playable) {
      root.append(fallbackCard(entry));
    } else {
      const lite = !!opts.lite && !opts.autoplay;
      const m = kind === "video"
        ? el("video", { class: "lm-video", preload: lite ? "none" : "metadata", playsinline: true })
        : el("audio", { class: "lm-audio", preload: lite ? "none" : "metadata" });
      m.controls = false;
      media = m;
      if (lite && m instanceof HTMLVideoElement) m.poster = api.thumbUrl(entry.path, 512, entry.modified);
      const vol = loadVolume();
      m.volume = vol.volume;
      m.muted = vol.muted;
      const rate = loadRate();
      m.defaultPlaybackRate = rate;
      m.playbackRate = rate;
      m.addEventListener("volumechange", () => saveVolume(m), sig);
      m.addEventListener("ratechange", () => saveRate(m.playbackRate), sig);
      m.addEventListener("error", showFallback, sig);
      if (m instanceof HTMLVideoElement) {
        // A "video" whose video track can't be decoded (e.g. HEVC) loads with 0x0 dimensions.
        m.addEventListener("loadedmetadata", () => { if (m.videoWidth === 0 && m.videoHeight === 0) showFallback(); }, sig);
      }
      if (opts.onEnded) m.addEventListener("ended", opts.onEnded, sig);
      if (opts.autoplay) m.addEventListener("canplay", () => { m.play().catch(() => { /* blocked */ }); }, { ...sig, once: true });

      // Resume chip (filled below for long media).
      const chipHost = el("div", { class: "lm-resume" });
      chipHost.hidden = true;

      const ctl = createControls({ media: m, entry, mode: opts.mode, signal: ac.signal, chip: chipHost, lite, queue: opts.queue });
      controls = ctl;

      // Subtitles (video only): sidecar .vtt/.srt next to the file, probed once (on first play in lite mode).
      let subsProbed = false;
      const probeSubs = () => {
        if (subsProbed || kind !== "video") return;
        subsProbed = true;
        findSubtitles(entry, () => disposed).then((url) => {
          if (!url) return;
          if (disposed || media !== m) { URL.revokeObjectURL(url); return; }
          subUrl = url;
          const track = el("track", { kind: "subtitles", label: "Subtitles", srclang: "und", default: true });
          track.src = url;
          m.append(track);
          // `default` only applies at load; force showing for tracks added later.
          queueMicrotask(() => { if (!disposed && media === m) ctl.enableCaptions(); });
        }).catch(() => { /* ignore */ });
      };
      if (lite) {
        m.addEventListener("play", () => { m.preload = "metadata"; probeSubs(); }, { ...sig, once: true });
      } else {
        probeSubs();
      }

      // Resume playback for long media.
      let lastSave = 0;
      m.addEventListener("loadedmetadata", () => {
        if (!Number.isFinite(m.duration) || m.duration < RESUME_MIN_DURATION) return;
        saveResume = () => { if (media === m && m.currentTime > 0) setResume(entry, m.currentTime, m.duration); };
        const t = getResume(entry);
        if (t > 5 && t < m.duration * 0.95 && m.currentTime < 1) {
          m.currentTime = t;
          const startOver = el("button", { class: "lm-resume-btn", type: "button" }, "Start over");
          startOver.addEventListener("click", (e) => { e.stopPropagation(); m.currentTime = 0; clearResume(entry); chipHost.hidden = true; }, sig);
          chipHost.replaceChildren(el("span", {}, `Resumed at ${formatClock(t)}`), el("span", { class: "lm-resume-dot" }, "·"), startOver);
          chipHost.hidden = false;
          chipTimer = window.setTimeout(() => { if (!disposed) chipHost.hidden = true; }, 8000);
        }
      }, sig);
      m.addEventListener("timeupdate", () => {
        const now = Date.now();
        if (now - lastSave > 5000) { lastSave = now; saveResume(); }
      }, sig);
      m.addEventListener("pause", () => saveResume(), sig);
      m.addEventListener("ended", () => clearResume(entry), sig);

      root.append(ctl.root);
      m.src = api.mediaUrl(entry.path);
      keyHandler = ctl.handleKey;
    }
  } else if (!entry.isDir && kind === "image" && canViewImage(entry.ext)) {
    const img = el("img", { class: "lm-img", decoding: "async", alt: entry.name, draggable: "false" });
    // Lite (preview pane): shell thumbnail first; fall back to the full image once if there is none.
    const useThumb = !!opts.lite && opts.mode === "compact" && entry.ext !== "svg" && entry.ext !== "gif";
    let triedFull = !useThumb;
    img.addEventListener("error", () => {
      if (disposed) return;
      if (!triedFull) { triedFull = true; img.src = api.mediaUrl(entry.path); return; }
      root.replaceChildren(infoCard(entry, { message: "This image can't be displayed." }));
    }, sig);
    if (opts.mode === "full") {
      const stage = el("div", { class: "lm-zoom" }, img);
      root.append(stage);
      keyHandler = setupZoom(stage, img, ac.signal);
    } else {
      root.append(el("div", { class: "lm-img-wrap" }, img));
    }
    img.src = useThumb ? api.thumbUrl(entry.path, 512, entry.modified) : api.mediaUrl(entry.path);
  } else if (isPdf(entry)) {
    const f = el("iframe", { class: "lm-pdf", title: entry.name });
    frame = f;
    const failed = () => {
      if (disposed || frame !== f) return;
      clearTimeout(pdfTimer);
      f.src = "about:blank";
      f.remove();
      frame = null;
      root.replaceChildren(infoCard(entry, { message: "This PDF couldn't be shown here.", button: "Open in default app" }));
    };
    f.addEventListener("load", () => clearTimeout(pdfTimer), sig);
    f.addEventListener("error", failed, sig);
    pdfTimer = window.setTimeout(failed, PDF_TIMEOUT_MS);
    root.append(el("div", { class: "lm-pdf-wrap" }, f));
    f.src = api.mediaUrl(entry.path);
  } else if (!entry.isDir && canViewText(entry.ext)) {
    const pre = el("pre", { class: "lm-text", tabindex: "0" });
    const status = el("div", { class: "lm-text-status" }, "Loading…");
    root.append(status, pre);
    api.readTextPreview(entry.path, 256 * 1024).then((p) => {
      if (disposed) return;
      if (p.binary) {
        root.replaceChildren(infoCard(entry, { message: "This file looks like binary data, not text." }));
        return;
      }
      pre.textContent = p.text;
      if (p.truncated) status.textContent = "Showing the first 256 KB — the file is truncated here.";
      else status.remove();
    }).catch((e) => {
      if (disposed) return;
      root.replaceChildren(infoCard(entry, { message: `Couldn't read file: ${errMsg(e)}` }));
    });
  } else {
    root.append(infoCard(entry));
  }

  if (opts.ownKeys) {
    root.tabIndex = -1;
    root.addEventListener("keydown", (e) => {
      if (isEditable(e.target)) return;
      keyHandler(e);
    }, { ...sig, capture: true });
  }

  return {
    root,
    kind,
    handleKey: (e) => (isEditable(e.target) ? false : keyHandler(e)),
    dispose() {
      if (disposed) return;
      disposed = true;
      try { saveResume(); } catch { /* ignore */ }
      saveResume = () => { /* none */ };
      clearTimeout(chipTimer);
      if (controls) { controls.destroy(); controls = null; }
      if (media) {
        media.querySelectorAll("track").forEach((t) => t.remove());
        releaseMedia(media);
        media = null;
      }
      if (subUrl) { URL.revokeObjectURL(subUrl); subUrl = null; }
      clearTimeout(pdfTimer);
      if (frame) { frame.src = "about:blank"; frame.remove(); frame = null; }
      root.querySelectorAll("img").forEach((img) => img.removeAttribute("src"));
      if (document.fullscreenElement && root.contains(document.fullscreenElement)) {
        document.exitFullscreen().catch(() => { /* ignore */ });
      }
      ac.abort();
      keyHandler = () => false;
      root.remove();
      root.replaceChildren();
    },
  };
}

/** Wheel zoom, drag pan and double-click 1:1/fit for the full viewer. Returns a key handler. */
function setupZoom(stage: HTMLElement, img: HTMLImageElement, signal: AbortSignal): (e: KeyboardEvent) => boolean {
  let scale = 1, x = 0, y = 0, fitMode = true;
  const sig = { signal };

  const fitScale = () => {
    const w = img.naturalWidth || 1, h = img.naturalHeight || 1;
    return Math.min(stage.clientWidth / w, stage.clientHeight / h, 1);
  };
  const apply = () => {
    img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    stage.classList.toggle("lm-zoomed", !fitMode);
  };
  const fit = () => {
    fitMode = true;
    scale = fitScale();
    x = (stage.clientWidth - img.naturalWidth * scale) / 2;
    y = (stage.clientHeight - img.naturalHeight * scale) / 2;
    apply();
  };
  const zoomAt = (next: number, cx: number, cy: number) => {
    next = Math.min(32, Math.max(0.02, next));
    x = cx - ((cx - x) * next) / scale;
    y = cy - ((cy - y) * next) / scale;
    scale = next;
    fitMode = false;
    apply();
  };

  img.addEventListener("load", () => { img.classList.add("lm-ready"); fit(); }, sig);
  const ro = new ResizeObserver(() => { if (fitMode && img.naturalWidth) fit(); });
  ro.observe(stage);
  signal.addEventListener("abort", () => ro.disconnect());

  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    zoomAt(scale * Math.pow(1.0015, -e.deltaY), e.clientX - r.left, e.clientY - r.top);
  }, { signal, passive: false });

  stage.addEventListener("dblclick", (e) => {
    const r = stage.getBoundingClientRect();
    if (fitMode && Math.abs(scale - 1) > 0.001) zoomAt(1, e.clientX - r.left, e.clientY - r.top);
    else fit();
  }, sig);

  let drag: { id: number; sx: number; sy: number; ox: number; oy: number } | null = null;
  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: x, oy: y };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add("lm-dragging");
  }, sig);
  stage.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    x = drag.ox + e.clientX - drag.sx;
    y = drag.oy + e.clientY - drag.sy;
    if (Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) > 3) fitMode = false;
    apply();
  }, sig);
  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    stage.classList.remove("lm-dragging");
  };
  stage.addEventListener("pointerup", end, sig);
  stage.addEventListener("pointercancel", end, sig);

  return (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey) return false;
    const cx = stage.clientWidth / 2, cy = stage.clientHeight / 2;
    switch (e.key) {
      case "+": case "=": zoomAt(scale * 1.25, cx, cy); break;
      case "-": case "_": zoomAt(scale / 1.25, cx, cy); break;
      case "0": fit(); break;
      case "1": zoomAt(1, cx, cy); break;
      default: return false;
    }
    e.preventDefault();
    return true;
  };
}
