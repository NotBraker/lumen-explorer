// String-only path helpers (Windows-first, tolerant of forward slashes).

const SEP_RE = /[\\/]+/;

export function basename(p: string): string {
  const t = p.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("\\"), t.lastIndexOf("/"));
  const b = i >= 0 ? t.slice(i + 1) : t;
  return b || p;
}

export function dirname(p: string): string {
  const t = p.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("\\"), t.lastIndexOf("/"));
  if (i < 0) return "";
  const d = t.slice(0, i);
  return /^[A-Za-z]:$/.test(d) ? d + "\\" : d;
}

/** Normalised key for comparing paths (case-insensitive, no trailing slash except drive roots). */
export function pathKey(p: string): string {
  let t = p.replace(/\//g, "\\");
  if (t.length > 3) t = t.replace(/\\+$/, "");
  return t.toLowerCase();
}

export const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);

/** Is `child` equal to or inside `parent`? */
export function isInside(child: string, parent: string): boolean {
  const c = pathKey(child);
  let p = pathKey(parent);
  if (c === p) return true;
  if (!p.endsWith("\\")) p += "\\";
  return c.startsWith(p);
}

export interface Crumb {
  label: string;
  path: string;
}

/** "C:\Users\me" -> [C:, Users, me] with cumulative paths. Handles UNC roots. */
export function crumbs(p: string): Crumb[] {
  if (isPage(p)) return [{ label: PAGES[p], path: p }];
  const norm = p.replace(/\//g, "\\");
  const out: Crumb[] = [];
  let rest: string;
  let acc: string;
  if (norm.startsWith("\\\\")) {
    const parts = norm.slice(2).split(SEP_RE).filter(Boolean);
    const root = "\\\\" + parts.slice(0, 2).join("\\");
    out.push({ label: "Network", path: "network:" }, { label: root, path: root });
    acc = root;
    rest = parts.slice(2).join("\\");
  } else {
    const m = /^([A-Za-z]:)\\?/.exec(norm);
    if (m) {
      acc = m[1] + "\\";
      out.push({ label: "This PC", path: "thispc:" }, { label: titleFor(acc), path: acc });
      rest = norm.slice(m[0].length);
    } else {
      acc = "";
      rest = norm;
    }
  }
  for (const seg of rest.split(SEP_RE)) {
    if (!seg) continue;
    acc = acc === "" ? seg : acc.endsWith("\\") ? acc + seg : acc + "\\" + seg;
    out.push({ label: seg, path: acc });
  }
  return out;
}

/** Built-in pages that aren't folders. */
export const PAGES: Record<string, string> = {
  "home:": "Home", "thispc:": "This PC", "gallery:": "Gallery", "recycle:": "Recycle Bin", "network:": "Network",
};
export const isPage = (p: string) => p in PAGES;
/** `\\\\server` (no share): listed through the shell, not the filesystem. */
export const isServer = (p: string) => /^\\\\[^\\]+\\?$/.test(p);
/** Shell icon names for the pages. */
export const PAGE_ICON: Record<string, [string, string]> = {
  "home:": ["shell:::{F874310E-B6B7-47DC-BC84-B9E6B38F5903}", "p-home"],
  "thispc:": ["shell:MyComputerFolder", "p-desktop"],
  "gallery:": ["shell:::{E88865EA-0E1C-4E20-9AA6-EDCD0212C87C}", "p-pictures"],
  "recycle:": ["shell:RecycleBinFolder", "p-recycle"],
  "network:": ["shell:NetworkPlacesFolder", "p-network"],
};

const driveNames = new Map<string, string>();
export function setDriveNames(drives: { path: string; name: string }[]): void {
  for (const d of drives) driveNames.set(pathKey(d.path), d.name);
}

/** Short tab title for a path. */
export function titleFor(p: string): string {
  if (isPage(p)) return PAGES[p];
  const drive = driveNames.get(pathKey(p));
  if (drive) return drive;
  if (/^[A-Za-z]:\\?$/.test(p)) return p.slice(0, 2);
  return basename(p);
}
