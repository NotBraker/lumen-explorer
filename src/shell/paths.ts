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
  const norm = p.replace(/\//g, "\\");
  const out: Crumb[] = [];
  let rest: string;
  let acc: string;
  if (norm.startsWith("\\\\")) {
    const parts = norm.slice(2).split(SEP_RE).filter(Boolean);
    const root = "\\\\" + parts.slice(0, 2).join("\\");
    out.push({ label: root, path: root });
    acc = root;
    rest = parts.slice(2).join("\\");
  } else {
    const m = /^([A-Za-z]:)\\?/.exec(norm);
    if (m) {
      acc = m[1] + "\\";
      out.push({ label: m[1], path: acc });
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

/** Short tab title for a path. */
export function titleFor(p: string): string {
  if (/^[A-Za-z]:\\?$/.test(p)) return p.slice(0, 2);
  return basename(p);
}
