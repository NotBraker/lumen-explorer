// Shared media/file player used by the preview pane and the full viewer.
// Memory rule: exactly one media element per player, released in dispose().
import "./media.css";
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
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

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

export function glyphFor(entry: Entry): SVGSVGElement {
  return entryIcon(entry);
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
    el("div", { class: "lm-card-glyph" }, glyphFor(entry)),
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
  /** Persist the resume position (set up for long media). */
  let saveResume: () => void = () => { /* none */ };

  const showFallback = () => {
    if (disposed) return;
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
        ? el("video", { class: "lm-video", controls: true, preload: lite ? "none" : "metadata", playsinline: true })
        : el("audio", { class: "lm-audio", controls: true, preload: lite ? "none" : "metadata" });
      media = m;
      if (lite && m instanceof HTMLVideoElement) m.poster = api.thumbUrl(entry.path, 512, entry.modified);
      const vol = loadVolume();
      m.volume = vol.volume;
      m.muted = vol.muted;
      m.addEventListener("volumechange", () => saveVolume(m), sig);
      m.addEventListener("error", showFallback, sig);
      if (m instanceof HTMLVideoElement) {
        // A "video" whose video track can't be decoded (e.g. HEVC) loads with 0x0 dimensions.
        m.addEventListener("loadedmetadata", () => { if (m.videoWidth === 0 && m.videoHeight === 0) showFallback(); }, sig);
      }
      if (opts.onEnded) m.addEventListener("ended", opts.onEnded, sig);
      if (opts.autoplay) m.addEventListener("canplay", () => { m.play().catch(() => { /* blocked */ }); }, { ...sig, once: true });

      const speed = el("select", { class: "lm-speed", title: "Playback speed", "aria-label": "Playback speed" },
        ...SPEEDS.map((s) => el("option", { value: String(s) }, `${s}×`)));
      speed.value = "1";
      speed.addEventListener("change", () => { m.playbackRate = parseFloat(speed.value) || 1; }, sig);
      m.addEventListener("ratechange", () => { speed.value = String(m.playbackRate); }, sig);

      // Subtitles (video only): sidecar .vtt/.srt next to the file, probed once (on first play in lite mode).
      const ccBtn = el("button", { class: "lm-cc", type: "button", title: "Subtitles (C)", "aria-label": "Toggle subtitles", "aria-pressed": "true" }, "CC");
      ccBtn.hidden = true;
      const setCc = (on: boolean) => {
        const tt = m.textTracks[0];
        if (!tt) return;
        tt.mode = on ? "showing" : "hidden";
        ccBtn.setAttribute("aria-pressed", String(on));
        ccBtn.classList.toggle("lm-cc-on", on);
      };
      ccBtn.addEventListener("click", () => setCc(m.textTracks[0]?.mode !== "showing"), sig);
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
          ccBtn.hidden = false;
          // `default` only applies at load; force showing for tracks added later.
          queueMicrotask(() => setCc(true));
        }).catch(() => { /* ignore */ });
      };
      if (lite) {
        m.addEventListener("play", () => { m.preload = "metadata"; probeSubs(); }, { ...sig, once: true });
      } else {
        probeSubs();
      }

      // Resume playback for long media.
      const chipHost = el("div", { class: "lm-resume" });
      chipHost.hidden = true;
      let lastSave = 0;
      m.addEventListener("loadedmetadata", () => {
        if (!Number.isFinite(m.duration) || m.duration < RESUME_MIN_DURATION) return;
        saveResume = () => { if (media === m && m.currentTime > 0) setResume(entry, m.currentTime, m.duration); };
        const t = getResume(entry);
        if (t > 5 && t < m.duration * 0.95 && m.currentTime < 1) {
          m.currentTime = t;
          const startOver = el("button", { class: "lm-resume-btn", type: "button" }, "Start over");
          startOver.addEventListener("click", () => { m.currentTime = 0; clearResume(entry); chipHost.hidden = true; }, sig);
          chipHost.replaceChildren(el("span", {}, `Resumed at ${formatClock(t)}`), el("span", { class: "lm-resume-dot" }, "·"), startOver);
          chipHost.hidden = false;
          window.setTimeout(() => { if (!disposed) chipHost.hidden = true; }, 8000);
        }
      }, sig);
      m.addEventListener("timeupdate", () => {
        const now = Date.now();
        if (now - lastSave > 5000) { lastSave = now; saveResume(); }
      }, sig);
      m.addEventListener("pause", () => saveResume(), sig);
      m.addEventListener("ended", () => clearResume(entry), sig);

      const bar = el("div", { class: "lm-mbar" },
        el("span", { class: "lm-keys-hint" }, kind === "video" ? "Space · ←/→ · ↑/↓ · F · M · C" : "Space · ←/→ · ↑/↓ · M"),
        el("span", { class: "lm-mbar-right" }, ccBtn, el("label", { class: "lm-speed-wrap" }, "Speed ", speed)),
      );

      if (kind === "video") {
        root.append(el("div", { class: "lm-video-wrap" }, m, chipHost), bar);
      } else {
        root.append(el("div", { class: "lm-audio-card" },
          el("div", { class: "lm-album" }, entryIcon(entry)),
          el("div", { class: "lm-audio-name", title: entry.name }, entry.name),
          chipHost,
          m,
          bar,
        ));
      }
      m.src = api.mediaUrl(entry.path);

      keyHandler = (e) => {
        if (e.ctrlKey || e.altKey || e.metaKey) return false;
        const cur = media;
        if (!cur) return false;
        switch (e.key) {
          case " ": case "Spacebar": case "k":
            if (cur.paused) cur.play().catch(() => { /* ignore */ }); else cur.pause();
            break;
          case "ArrowLeft": cur.currentTime = Math.max(0, cur.currentTime - 5); break;
          case "ArrowRight":
            cur.currentTime = Math.min(Number.isFinite(cur.duration) ? cur.duration : Infinity, cur.currentTime + 5);
            break;
          case "ArrowUp": cur.muted = false; cur.volume = Math.min(1, Math.round((cur.volume + 0.1) * 10) / 10); break;
          case "ArrowDown": cur.volume = Math.max(0, Math.round((cur.volume - 0.1) * 10) / 10); break;
          case "m": case "M": cur.muted = !cur.muted; break;
          case "c": case "C":
            if (!cur.textTracks.length) return false;
            ccBtn.click();
            break;
          case "f": case "F":
            if (!(cur instanceof HTMLVideoElement)) return false;
            if (document.fullscreenElement) document.exitFullscreen().catch(() => { /* ignore */ });
            else cur.requestFullscreen().catch(() => { /* ignore */ });
            break;
          default: return false;
        }
        e.preventDefault();
        e.stopPropagation();
        return true;
      };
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
      if (media) {
        media.querySelectorAll("track").forEach((t) => t.remove());
        releaseMedia(media);
        media = null;
      }
      if (subUrl) { URL.revokeObjectURL(subUrl); subUrl = null; }
      clearTimeout(pdfTimer);
      if (frame) { frame.src = "about:blank"; frame.remove(); frame = null; }
      const img = root.querySelector("img");
      if (img) img.removeAttribute("src");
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
