// Media helpers: sidecar subtitles (SRT/VTT) and resume-playback storage. No DOM building here.
import { api, type Entry } from "../api";

// ---------- subtitles ----------

/** Convert SubRip text to WebVTT (in memory). VTT input is returned normalized. */
export function srtToVtt(src: string): string {
  let t = src.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (/^WEBVTT/.test(t)) return t;
  t = t.replace(/(\d+:\d{2}:\d{2}),(\d{1,3})/g, "$1.$2");
  // Some SRTs omit hours ("00:01,000 --> ...") — VTT accepts mm:ss.ttt already.
  t = t.replace(/(^|\s)(\d{2}:\d{2}),(\d{3})/g, "$1$2.$3");
  return `WEBVTT\n\n${t.trim()}\n`;
}

function splitPath(path: string): { dir: string; stem: string } {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  const dir = i >= 0 ? path.slice(0, i) : "";
  const name = i >= 0 ? path.slice(i + 1) : path;
  const dot = name.lastIndexOf(".");
  return { dir, stem: dot > 0 ? name.slice(0, dot) : name };
}

const SUB_SUFFIXES = [".vtt", ".srt", ".en.vtt", ".en.srt", ".eng.srt", ".english.srt"];

/**
 * Look for a sidecar subtitle next to `entry` (same base name) and return a WebVTT Blob URL,
 * or null. The caller owns the URL and must revoke it. `isCancelled` stops further probing.
 */
export async function findSubtitles(entry: Entry, isCancelled: () => boolean): Promise<string | null> {
  const { dir, stem } = splitPath(entry.path);
  if (!dir) return null;
  for (const suffix of SUB_SUFFIXES) {
    if (isCancelled()) return null;
    try {
      const p = await api.readTextPreview(`${dir}\\${stem}${suffix}`, 2 * 1024 * 1024);
      if (isCancelled()) return null;
      if (p.binary || !p.text.trim()) continue;
      const vtt = srtToVtt(p.text);
      return URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
    } catch {
      /* not found / unreadable: try the next candidate */
    }
  }
  return null;
}

// ---------- resume playback ----------

const RESUME_KEY = "lumen.media.resume";
const RESUME_CAP = 300;
export const RESUME_MIN_DURATION = 120;

type ResumeMap = Record<string, { t: number; at: number }>;

const resumeKey = (e: Entry) => `${e.path}|${e.size}`;

function loadMap(): ResumeMap {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(RESUME_KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as ResumeMap) : {};
  } catch { return {}; }
}

function saveMap(map: ResumeMap): void {
  const keys = Object.keys(map);
  if (keys.length > RESUME_CAP) {
    keys.sort((a, b) => (map[a].at ?? 0) - (map[b].at ?? 0));
    for (const k of keys.slice(0, keys.length - RESUME_CAP)) delete map[k];
  }
  try { localStorage.setItem(RESUME_KEY, JSON.stringify(map)); } catch { /* storage full/unavailable */ }
}

export function getResume(e: Entry): number {
  const v = loadMap()[resumeKey(e)];
  return v && Number.isFinite(v.t) ? v.t : 0;
}

/** Store (or clear) the position. Cleared when near the end or at the start. */
export function setResume(e: Entry, time: number, duration: number): void {
  if (!Number.isFinite(duration) || duration < RESUME_MIN_DURATION) return;
  const map = loadMap();
  const k = resumeKey(e);
  if (time < 5 || time >= duration * 0.95) {
    if (!(k in map)) return;
    delete map[k];
  } else {
    map[k] = { t: Math.floor(time), at: Date.now() };
  }
  saveMap(map);
}

export function clearResume(e: Entry): void {
  const map = loadMap();
  const k = resumeKey(e);
  if (k in map) { delete map[k]; saveMap(map); }
}

export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p2 = (x: number) => String(x).padStart(2, "0");
  return h ? `${h}:${p2(m)}:${p2(r)}` : `${m}:${p2(r)}`;
}
