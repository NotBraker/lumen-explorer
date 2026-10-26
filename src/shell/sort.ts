// Smart sorting, grouping and filtering. Pure functions over backend entries:
// entries are never copied deeply; derived arrays only hold references.

import type { Entry } from "../api";
import { extsOf, kindOf, KIND_LABEL, type Kind } from "../kinds";

export type SortKey = "name" | "kind" | "ext" | "size" | "modified";
export type GroupBy = "none" | "kind" | "date" | "size";

export const SORT_LABEL: Record<SortKey, string> = {
  name: "Name", kind: "Kind", ext: "Extension", size: "Size", modified: "Date modified",
};
export const GROUP_LABEL: Record<GroupBy, string> = {
  none: "None", kind: "Kind", date: "Date modified", size: "Size",
};

export interface GroupHeader {
  header: true;
  id: string;
  label: string;
  count: number;
  bytes: number;
  collapsed: boolean;
}

/** A display row: an entry, or a group header. */
export type Row = Entry | GroupHeader;
export const isHeader = (r: Row): r is GroupHeader => (r as GroupHeader).header === true;

// One collator for the whole app (creating collators is expensive).
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export const compareNames = (a: string, b: string): number => collator.compare(a, b);

type Cmp = (a: Entry, b: Entry) => number;

/** Size used for sorting: lets folders sort by their (lazily computed) total size. */
export type SizeOf = (e: Entry) => number;
const plainSize: SizeOf = (e) => e.size;

function comparator(key: SortKey, asc: boolean, sizeOf: SizeOf): Cmp {
  const d = asc ? 1 : -1;
  const name = (a: Entry, b: Entry) => collator.compare(a.name, b.name);
  let inner: Cmp;
  switch (key) {
    case "name":
      inner = (a, b) => d * name(a, b);
      break;
    case "size":
      inner = (a, b) => {
        const x = sizeOf(a), y = sizeOf(b);
        return x === y ? name(a, b) : x < y ? -d : d;
      };
      break;
    case "modified":
      inner = (a, b) => (a.modified === b.modified ? name(a, b) : a.modified < b.modified ? -d : d);
      break;
    case "ext":
      inner = (a, b) => (a.ext === b.ext ? name(a, b) : d * collator.compare(a.ext, b.ext));
      break;
    case "kind":
      inner = (a, b) => {
        const ka = KIND_LABEL[kindOf(a.ext, a.isDir)];
        const kb = KIND_LABEL[kindOf(b.ext, b.isDir)];
        return ka === kb ? name(a, b) : d * collator.compare(ka, kb);
      };
      break;
  }
  // Folders always first regardless of direction.
  return (a, b) => (a.isDir === b.isDir ? inner(a, b) : a.isDir ? -1 : 1);
}

/** Above this size we sort on precomputed keys instead of calling the collator per compare. */
const FAST_SORT_MIN = 5000;

/** Sorts the array in place (it is the backend listing; we own it). */
export function sortInPlace(entries: Entry[], key: SortKey, asc: boolean, sizeOf: SizeOf = plainSize): Entry[] {
  if (entries.length < FAST_SORT_MIN) return entries.sort(comparator(key, asc, sizeOf));
  return sortFast(entries, key, asc, sizeOf);
}

// ---- fast path for huge folders ---------------------------------------------
// Decorate once (O(n) key building), then sort indices with cheap string/number compares.
// The natural-sort key lower-cases, strips accents and zero-pads digit runs so plain
// code-unit comparison matches the collator's numeric, base-sensitivity order closely.

const DIGITS_RE = /\d+/g;
const ACCENTS_RE = /\p{M}/gu; // combining marks left by NFD
const NON_ASCII_RE = /[^\x00-\x7f]/;

function padDigits(m: string): string {
  const t = m.replace(/^0+(?=\d)/, "");
  return t.length >= 20 ? t : "00000000000000000000".slice(t.length) + t;
}

export function naturalKey(name: string): string {
  let k = name.toLowerCase();
  if (NON_ASCII_RE.test(k)) k = k.normalize("NFD").replace(ACCENTS_RE, "");
  return k.replace(DIGITS_RE, padDigits);
}

function sortFast(entries: Entry[], key: SortKey, asc: boolean, sizeOf: SizeOf): Entry[] {
  const n = entries.length;
  const d = asc ? 1 : -1;
  const names = new Array<string>(n);
  const dirs = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    names[i] = naturalKey(entries[i].name);
    dirs[i] = entries[i].isDir ? 1 : 0;
  }
  let num: Float64Array | null = null;
  let str: string[] | null = null;
  if (key === "size" || key === "modified") {
    num = new Float64Array(n);
    for (let i = 0; i < n; i++) num[i] = key === "size" ? sizeOf(entries[i]) : entries[i].modified;
  } else if (key === "ext" || key === "kind") {
    str = new Array<string>(n);
    for (let i = 0; i < n; i++) {
      const e = entries[i];
      str[i] = key === "ext" ? e.ext : KIND_LABEL[kindOf(e.ext, e.isDir)];
    }
  }
  const nameDir = key === "name" ? d : 1;
  const idx = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  idx.sort((a, b) => {
    if (dirs[a] !== dirs[b]) return dirs[b] - dirs[a];
    if (num) {
      const x = num[a], y = num[b];
      if (x !== y) return x < y ? -d : d;
    } else if (str) {
      const x = str[a], y = str[b];
      if (x !== y) return x < y ? -d : d;
    }
    const x = names[a], y = names[b];
    return x === y ? 0 : x < y ? -nameDir : nameDir;
  });
  const copy = entries.slice();
  for (let i = 0; i < n; i++) entries[i] = copy[idx[i]];
  return entries;
}

// ---- filtering ------------------------------------------------------------

const UNITS: Record<string, number> = {
  "": 1, b: 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4,
};

const KIND_ALIASES: Record<string, Kind> = {
  dir: "folder", folder: "folder", folders: "folder", video: "video", videos: "video", movie: "video",
  audio: "audio", music: "audio", sound: "audio", image: "image", images: "image", img: "image",
  picture: "image", pictures: "image", photo: "image", code: "code", source: "code", text: "text",
  txt: "text", doc: "document", docs: "document", document: "document", documents: "document",
  archive: "archive", archives: "archive", zip: "archive", exe: "executable", program: "executable",
  programs: "executable", executable: "executable", app: "executable", font: "font", fonts: "font",
  "3d": "model3d", model: "model3d", model3d: "model3d", models: "model3d", other: "other",
  game: "game", games: "game", roblox: "game", minecraft: "game", mc: "game",
};

function globToRegex(glob: string): RegExp {
  let src = "";
  for (const ch of glob) {
    if (ch === "*") src += ".*";
    else if (ch === "?") src += ".";
    else src += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + src + "$", "i");
}

type Pred = (e: Entry) => boolean;

/** Parses the filter box: substrings, globs (`*.mp4`), `kind:video`, `ext:java,kt`, `size>10mb`. */
export function parseFilter(q: string): Pred | null {
  const tokens = q.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  const preds: Pred[] = [];
  for (const raw of tokens) {
    const neg = raw.length > 1 && raw.startsWith("-");
    const tok = neg ? raw.slice(1) : raw;
    const p = tokenPred(tok);
    preds.push(neg ? (e) => !p(e) : p);
  }
  if (preds.length === 1) return preds[0];
  return (e) => {
    for (const p of preds) if (!p(e)) return false;
    return true;
  };
}

function parseKinds(v: string): Set<Kind> {
  const kinds = new Set<Kind>();
  for (const part of v.toLowerCase().split(",")) {
    const k = KIND_ALIASES[part];
    if (k) kinds.add(k);
    else for (const [kk, label] of Object.entries(KIND_LABEL)) if (label.toLowerCase().startsWith(part)) kinds.add(kk as Kind);
  }
  return kinds;
}

const parseExts = (v: string) => v.toLowerCase().split(",").map((s) => s.replace(/^\*?\./, "")).filter(Boolean);

function tokenPred(tok: string): Pred {
  let m = /^kind:(.+)$/i.exec(tok);
  if (m) {
    const kinds = parseKinds(m[1]);
    return (e) => kinds.has(kindOf(e.ext, e.isDir));
  }
  m = /^ext:(.+)$/i.exec(tok);
  if (m) {
    const exts = new Set(parseExts(m[1]));
    return (e) => !e.isDir && exts.has(e.ext);
  }
  m = /^size(<=|>=|<|>|=)(\d+(?:\.\d+)?)([a-z]*)$/i.exec(tok);
  if (m && m[3].toLowerCase() in UNITS) {
    const n = parseFloat(m[2]) * UNITS[m[3].toLowerCase()];
    const op = m[1];
    return (e) => {
      if (e.isDir) return false;
      const s = e.size;
      return op === ">" ? s > n : op === "<" ? s < n : op === ">=" ? s >= n : op === "<=" ? s <= n : s === n;
    };
  }
  if (tok.includes("*") || tok.includes("?")) {
    const re = globToRegex(tok);
    return (e) => re.test(e.name);
  }
  const needle = tok.toLowerCase();
  return (e) => e.name.toLowerCase().includes(needle);
}

export interface SearchSpec {
  /** Substring the backend can pre-match on ("" = any name). */
  text: string;
  /** Extensions the backend can pre-match on (empty = any). */
  exts: string[];
  dirsOnly: boolean;
  /** Full filter, applied to the backend's results. */
  pred: Pred | null;
}

/**
 * Turns a filter-box query into a deep search: the backend gets a cheap superset
 * (one literal + one extension/folder narrowing), the full predicate does the rest.
 */
export function searchSpec(q: string): SearchSpec {
  let text = "";
  let exts: string[] | null = null;
  let dirsOnly = false;
  for (const tok of q.trim().split(/\s+/).filter(Boolean)) {
    if (tok.length > 1 && tok.startsWith("-")) continue; // negations only filter client-side
    let m = /^kind:(.+)$/i.exec(tok);
    if (m) {
      const kinds = parseKinds(m[1]);
      if (kinds.size === 1 && kinds.has("folder")) dirsOnly = true;
      else if (!exts && kinds.size && !kinds.has("folder") && !kinds.has("other")) exts = [...kinds].flatMap(extsOf);
      continue;
    }
    m = /^ext:(.+)$/i.exec(tok);
    if (m) {
      exts ??= parseExts(m[1]);
      continue;
    }
    if (/^size(<=|>=|<|>|=)/i.test(tok)) continue;
    m = /^\*\.([^*?.]+)$/.exec(tok);
    if (m) {
      exts ??= [m[1].toLowerCase()];
      continue;
    }
    for (const lit of tok.split(/[*?]+/)) if (lit.length > text.length) text = lit;
  }
  if (exts) dirsOnly = false;
  return { text: text.toLowerCase(), exts: exts ?? [], dirsOnly, pred: parseFilter(q) };
}

// ---- grouping ---------------------------------------------------------------

const KIND_ORDER: Kind[] = [
  "folder", "video", "audio", "image", "document", "code", "text", "archive", "executable", "font", "model3d", "game", "other",
];

const SIZE_BUCKETS: [string, number][] = [
  ["Empty", 1], ["Tiny (< 16 KB)", 16 * 1024], ["Small (< 1 MB)", 1024 ** 2],
  ["Medium (< 128 MB)", 128 * 1024 ** 2], ["Large (< 1 GB)", 1024 ** 3], ["Huge (≥ 1 GB)", Infinity],
];

const DATE_LABELS = ["Today", "Yesterday", "This week", "This month", "This year", "Older", "Unknown date"];

interface Grouper {
  labels: string[];
  ids: string[];
  of: (e: Entry) => number;
}

function grouper(by: Exclude<GroupBy, "none">): Grouper {
  if (by === "kind") {
    const idx = new Map<Kind, number>(KIND_ORDER.map((k, i) => [k, i]));
    return {
      labels: KIND_ORDER.map((k) => KIND_LABEL[k]),
      ids: KIND_ORDER.map((k) => "kind:" + k),
      of: (e) => idx.get(kindOf(e.ext, e.isDir))!,
    };
  }
  if (by === "size") {
    const labels = ["Folders", ...SIZE_BUCKETS.map((b) => b[0])];
    return {
      labels,
      ids: labels.map((l) => "size:" + l),
      of: (e) => {
        if (e.isDir) return 0;
        for (let i = 0; i < SIZE_BUCKETS.length; i++) if (e.size < SIZE_BUCKETS[i][1]) return i + 1;
        return SIZE_BUCKETS.length;
      },
    };
  }
  // date buckets, computed once per derive
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = today - 86_400_000;
  const dow = (now.getDay() + 6) % 7; // Monday = 0
  const week = today - dow * 86_400_000;
  const month = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const year = new Date(now.getFullYear(), 0, 1).getTime();
  return {
    labels: DATE_LABELS,
    ids: DATE_LABELS.map((l) => "date:" + l),
    of: (e) => {
      const m = e.modified;
      if (m <= 0) return 6;
      if (m >= today) return 0;
      if (m >= yesterday) return 1;
      if (m >= week) return 2;
      if (m >= month) return 3;
      if (m >= year) return 4;
      return 5;
    },
  };
}

export interface Derived {
  /** Display rows (headers + entries of expanded groups). */
  rows: Row[];
  /** Entries in display order, excluding collapsed groups. */
  visible: Entry[];
  /** Entries matching the filter (including collapsed groups). */
  matched: Entry[];
}

/**
 * Builds display rows from an already-sorted listing. Cheap: O(n), no sorting.
 * With no filter and no grouping it returns the input array itself (zero copies).
 */
export function derive(sorted: Entry[], groupBy: GroupBy, filter: string, collapsed: Set<string>): Derived {
  const pred = parseFilter(filter);
  const matched = pred ? sorted.filter(pred) : sorted;
  if (groupBy === "none") return { rows: matched, visible: matched, matched };

  const g = grouper(groupBy);
  const buckets: Entry[][] = g.labels.map(() => []);
  for (let i = 0; i < matched.length; i++) {
    const e = matched[i];
    buckets[g.of(e)].push(e);
  }
  const rows: Row[] = [];
  const visible: Entry[] = [];
  for (let b = 0; b < buckets.length; b++) {
    const list = buckets[b];
    if (!list.length) continue;
    const id = g.ids[b];
    const isCollapsed = collapsed.has(id);
    let bytes = 0;
    for (let i = 0; i < list.length; i++) bytes += list[i].size;
    rows.push({ header: true, id, label: g.labels[b], count: list.length, bytes, collapsed: isCollapsed });
    if (!isCollapsed) {
      for (let i = 0; i < list.length; i++) {
        rows.push(list[i]);
        visible.push(list[i]);
      }
    }
  }
  return { rows, visible, matched };
}
