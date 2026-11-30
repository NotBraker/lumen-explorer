// Smart sorting, grouping and filtering. Pure functions over backend entries:
// entries are never copied deeply; derived arrays only hold references.

import type { Entry } from "../api";
import { extsOf, kindOf, KIND_LABEL, type Kind } from "../kinds";
import { typeName } from "./types";

export type SortKey = "name" | "modified" | "type" | "size" | "created" | "accessed" | "ext" | "kind" | "original" | "deleted";
export type GroupBy = "none" | "name" | "date" | "type" | "size" | "created" | "kind";

export const SORT_LABEL: Record<SortKey, string> = {
  name: "Name", modified: "Date modified", type: "Type", size: "Size", created: "Date created", accessed: "Date accessed",
  ext: "File extension", kind: "Kind", original: "Original Location", deleted: "Date Deleted",
};
export const GROUP_LABEL: Record<GroupBy, string> = {
  none: "(None)", name: "Name", date: "Date modified", type: "Type", size: "Size", created: "Date created", kind: "Kind",
};

/** Text sort keys other than the name; null for numeric ones. */
function textKey(key: SortKey): ((e: Entry) => string) | null {
  switch (key) {
    case "type": return typeName;
    case "ext": return (e) => e.ext;
    case "kind": return (e) => KIND_LABEL[kindOf(e.ext, e.isDir)];
    case "original": return (e) => e.original ?? "";
    default: return null;
  }
}
function numberKey(key: SortKey, sizeOf: SizeOf): (e: Entry) => number {
  switch (key) {
    case "size": return sizeOf;
    case "created": return (e) => e.created;
    case "accessed": return (e) => e.accessed;
    case "deleted": return (e) => e.deleted ?? 0;
    default: return (e) => e.modified;
  }
}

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
  const text = textKey(key);
  if (key === "name") inner = (a, b) => d * name(a, b);
  else if (text) {
    inner = (a, b) => {
      const x = text(a), y = text(b);
      return x === y ? name(a, b) : d * collator.compare(x, y);
    };
  } else {
    const num = numberKey(key, sizeOf);
    inner = (a, b) => {
      const x = num(a), y = num(b);
      return x === y ? name(a, b) : x < y ? -d : d;
    };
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
  const text = textKey(key);
  if (text) str = entries.map((e) => text(e).toLowerCase());
  else if (key !== "name") {
    const of = numberKey(key, sizeOf);
    num = Float64Array.from(entries, of);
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

/** Start of a `date:` range: today, yesterday, week, month, year. */
function dateStart(v: string): number {
  const n = new Date();
  const day = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  if (v === "today") return day;
  if (v === "yesterday") return day - 86_400_000;
  if (v === "week") return day - n.getDay() * 86_400_000;
  if (v === "month") return new Date(n.getFullYear(), n.getMonth(), 1).getTime();
  if (v === "year") return new Date(n.getFullYear(), 0, 1).getTime();
  return Date.parse(v) || 0;
}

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
  m = /^date:(.+)$/i.exec(tok);
  if (m) {
    const from = dateStart(m[1].toLowerCase());
    return (e) => e.modified >= from;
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
    if (/^(size(<=|>=|<|>|=)|date:)/i.test(tok)) continue;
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

const KB = 1024, MB = 1024 ** 2, GB = 1024 ** 3;
const SIZE_BUCKETS: [string, number][] = [
  ["Empty (0 KB)", 1], ["Tiny (0 - 16 KB)", 16 * KB], ["Small (16 KB - 1 MB)", MB], ["Medium (1 - 128 MB)", 128 * MB],
  ["Large (128 MB - 1 GB)", GB], ["Huge (1 - 4 GB)", 4 * GB], ["Gigantic (> 4 GB)", Infinity],
];

const DATE_LABELS = ["Today", "Yesterday", "Earlier this week", "Last week", "Earlier this month", "Last month", "Earlier this year", "A long time ago", "Unspecified"];
const NAME_LABELS = ["0 - 9", "A - H", "I - P", "Q - Z", "Other"];

export interface Grouper {
  labels: string[];
  of: (e: Entry) => number;
}

/** Date buckets, computed once per grouping. */
function dateGrouper(get: (e: Entry) => number): Grouper {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const DAY = 86_400_000;
  const week = today - now.getDay() * DAY;
  const starts = [
    today, today - DAY, week, week - 7 * DAY,
    new Date(now.getFullYear(), now.getMonth(), 1).getTime(),
    new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(),
    new Date(now.getFullYear(), 0, 1).getTime(),
  ];
  return {
    labels: DATE_LABELS,
    of: (e) => {
      const m = get(e);
      if (m <= 0) return 8;
      const i = starts.findIndex((s) => m >= s);
      return i < 0 ? 7 : i;
    },
  };
}

/** `entries` is only needed for groupings whose labels depend on the content (type). */
export function grouper(by: Exclude<GroupBy, "none">, entries: Entry[]): Grouper {
  switch (by) {
    case "kind": {
      const idx = new Map<Kind, number>(KIND_ORDER.map((k, i) => [k, i]));
      return { labels: KIND_ORDER.map((k) => KIND_LABEL[k]), of: (e) => idx.get(kindOf(e.ext, e.isDir))! };
    }
    case "size":
      return {
        labels: [...SIZE_BUCKETS.map((b) => b[0]), "Unspecified"],
        of: (e) => (e.isDir ? SIZE_BUCKETS.length : SIZE_BUCKETS.findIndex((b) => e.size < b[1])),
      };
    case "type": {
      const labels = [...new Set(entries.map(typeName))].sort((a, b) => collator.compare(a, b));
      const idx = new Map(labels.map((l, i) => [l, i]));
      return { labels, of: (e) => idx.get(typeName(e)) ?? 0 };
    }
    case "name":
      return {
        labels: NAME_LABELS,
        of: (e) => {
          const c = e.name[0]?.normalize("NFD")[0]?.toLowerCase() ?? "";
          return c >= "0" && c <= "9" ? 0 : c >= "a" && c <= "h" ? 1 : c >= "i" && c <= "p" ? 2 : c >= "q" && c <= "z" ? 3 : 4;
        },
      };
    case "created":
      return dateGrouper((e) => e.created);
    case "date":
      return dateGrouper((e) => e.modified);
  }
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
export function derive(
  sorted: Entry[],
  groupBy: GroupBy,
  filter: string,
  collapsed: Set<string>,
  groupDesc = false,
  extra: ((e: Entry) => boolean) | null = null,
): Derived {
  const pred = parseFilter(filter);
  let matched = pred ? sorted.filter(pred) : sorted;
  if (extra) matched = matched.filter(extra);
  if (groupBy === "none") return { rows: matched, visible: matched, matched };

  const g = grouper(groupBy, matched);
  const buckets: Entry[][] = g.labels.map(() => []);
  for (let i = 0; i < matched.length; i++) {
    const e = matched[i];
    buckets[g.of(e)].push(e);
  }
  const rows: Row[] = [];
  const visible: Entry[] = [];
  for (let n = 0; n < buckets.length; n++) {
    const b = groupDesc ? buckets.length - 1 - n : n;
    const list = buckets[b];
    if (!list.length) continue;
    const id = groupBy + ":" + g.labels[b];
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
