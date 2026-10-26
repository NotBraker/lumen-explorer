// Pure batch-rename engine (no DOM). Rules are applied in a fixed order:
// find & replace -> change case -> prefix/suffix -> numbering -> remove characters.
import type { Entry } from "../api";

export type CaseMode = "keep" | "lower" | "upper" | "title" | "sentence";
export type SortMode = "list" | "name" | "modified" | "size";

export interface RenameRules {
  find: string;
  replace: string;
  regex: boolean;
  caseSensitive: boolean;
  includeExt: boolean;
  caseMode: CaseMode;
  prefix: string;
  suffix: string;
  numbering: boolean;
  template: string;
  start: number;
  step: number;
  pad: number;
  trim: boolean;
  collapse: boolean;
  underscores: boolean;
  dashes: boolean;
  dots: boolean;
}

export const DEFAULT_RULES: RenameRules = {
  find: "", replace: "", regex: false, caseSensitive: false, includeExt: false,
  caseMode: "keep", prefix: "", suffix: "",
  numbering: false, template: "{name} {n}", start: 1, step: 1, pad: 0,
  trim: false, collapse: false, underscores: false, dashes: false, dots: false,
};

export interface RenameRow {
  entry: Entry;
  oldName: string;
  newName: string;
  changed: boolean;
  /** Problem with the new name, or null. */
  error: string | null;
}

export interface RenameResult {
  rows: RenameRow[];
  /** Regex compile error, if any (nothing is renamed then). */
  ruleError: string | null;
  changed: number;
  conflicts: number;
}

/** Split a real file name into stem + extension (without dot). Folders and dotfiles have no extension. */
export function splitName(name: string, isDir: boolean): { stem: string; ext: string } {
  if (isDir) return { stem: name, ext: "" };
  const i = name.lastIndexOf(".");
  if (i <= 0) return { stem: name, ext: "" };
  return { stem: name.slice(0, i), ext: name.slice(i + 1) };
}

const join = (stem: string, ext: string) => (ext ? `${stem}.${ext}` : stem);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function titleCase(s: string): string {
  return s.toLowerCase().replace(/(^|[\s_\-.(\[])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());
}

function sentenceCase(s: string): string {
  const lower = s.toLowerCase();
  return lower.replace(/\p{L}/u, (c) => c.toUpperCase());
}

function pad(n: number, width: number): string {
  const neg = n < 0;
  const s = String(Math.abs(n)).padStart(Math.max(0, width), "0");
  return neg ? "-" + s : s;
}

function isoDate(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const p2 = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

function parentName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2].replace(/:$/, "") : "";
}

const INVALID = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

export function validateName(name: string): string | null {
  if (!name.trim()) return "Empty name";
  if (INVALID.test(name)) return 'Contains < > : " / \\ | ? * or control characters';
  if (/[. ]$/.test(name)) return "Ends with a dot or space";
  if (RESERVED.test(name)) return "Reserved Windows name";
  if (name.length > 255) return "Name too long";
  return null;
}

export function sortEntries(entries: Entry[], mode: SortMode): Entry[] {
  const list = [...entries];
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  if (mode === "name") list.sort((a, b) => coll.compare(a.name, b.name));
  else if (mode === "modified") list.sort((a, b) => a.modified - b.modified || coll.compare(a.name, b.name));
  else if (mode === "size") list.sort((a, b) => a.size - b.size || coll.compare(a.name, b.name));
  return list;
}

export function computeRenames(ordered: Entry[], r: RenameRules): RenameResult {
  let re: RegExp | null = null;
  let ruleError: string | null = null;
  if (r.find) {
    try {
      re = new RegExp(r.regex ? r.find : escapeRegex(r.find), (r.caseSensitive ? "g" : "gi") + (r.regex ? "" : "u"));
    } catch (e) {
      ruleError = e instanceof Error ? e.message : `Invalid regular expression: ${String(e)}`;
    }
  }

  const rows: RenameRow[] = ordered.map((entry, idx) => {
    const orig = splitName(entry.name, entry.isDir);
    let { stem, ext } = orig;
    if (ruleError) return { entry, oldName: entry.name, newName: entry.name, changed: false, error: null };

    // 1. find & replace
    if (re) {
      re.lastIndex = 0;
      if (r.includeExt) {
        const full = join(stem, ext).replace(re, r.replace);
        ({ stem, ext } = splitName(full, entry.isDir));
      } else {
        stem = stem.replace(re, r.replace);
      }
    }
    // 2. case
    switch (r.caseMode) {
      case "lower": stem = stem.toLowerCase(); break;
      case "upper": stem = stem.toUpperCase(); break;
      case "title": stem = titleCase(stem); break;
      case "sentence": stem = sentenceCase(stem); break;
      default: break;
    }
    // 3. prefix / suffix
    stem = r.prefix + stem + r.suffix;
    // 4. numbering
    if (r.numbering) {
      const n = r.start + idx * r.step;
      const tpl = r.template || "{name} {n}";
      stem = tpl.replace(/\{(name|n|ext|date|parent)\}/g, (_m, t: string) => {
        switch (t) {
          case "name": return orig.stem;
          case "n": return pad(n, r.pad);
          case "ext": return orig.ext;
          case "date": return isoDate(entry.modified);
          default: return parentName(entry.path);
        }
      });
    }
    // 5. remove characters
    if (r.underscores) stem = stem.replace(/_/g, " ");
    if (r.dashes) stem = stem.replace(/-/g, " ");
    if (r.dots) stem = stem.replace(/\./g, " ");
    if (r.collapse) stem = stem.replace(/\s{2,}/g, " ");
    if (r.trim) stem = stem.trim();

    const newName = join(stem, ext);
    return { entry, oldName: entry.name, newName, changed: newName !== entry.name, error: validateName(newName) };
  });

  // Duplicate final names within the batch (case-insensitive), changed or not.
  const counts = new Map<string, number>();
  for (const row of rows) {
    const k = row.newName.toLowerCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let changed = 0, conflicts = 0;
  for (const row of rows) {
    if (!row.error && (counts.get(row.newName.toLowerCase()) ?? 0) > 1) row.error = "Duplicate name in this batch";
    if (row.changed) {
      changed++;
      if (row.error) conflicts++;
    } else if (row.error && row.error.startsWith("Duplicate")) {
      conflicts++;
    } else {
      row.error = null; // unchanged names that already exist are fine
    }
  }
  return { rows, ruleError, changed, conflicts };
}

/**
 * Order renames so that a file is renamed before another one takes its old name
 * (a -> b while b -> c: rename b first). Returns null when there is a cycle (a <-> b).
 */
export function orderRenames(rows: RenameRow[]): RenameRow[] | null {
  const changed = rows.filter((r) => r.changed);
  const byOld = new Map<string, RenameRow>();
  for (const r of changed) byOld.set(r.oldName.toLowerCase(), r);
  const out: RenameRow[] = [];
  const state = new Map<RenameRow, 1 | 2>();
  const visit = (r: RenameRow): boolean => {
    const s = state.get(r);
    if (s === 2) return true;
    if (s === 1) return false;
    state.set(r, 1);
    const blocker = byOld.get(r.newName.toLowerCase());
    if (blocker && blocker !== r && !visit(blocker)) return false;
    state.set(r, 2);
    out.push(r);
    return true;
  };
  for (const r of changed) if (!visit(r)) return null;
  return out;
}
