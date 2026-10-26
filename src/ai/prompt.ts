// Pure prompt builder for the AI Sort feature. No DOM access; deterministic for equal input.
import type { Entry, FolderTree } from "../api";
import { kindOf } from "../kinds";
import { formatSize } from "../ui/common";

export const PROMPT_CHAR_LIMIT = 120_000;

export interface PromptInput {
  /** Absolute root path; only its last segment is put into the prompt. */
  root: string;
  tree: FolderTree;
  selected: Entry[];
  /** Optional free-text instructions from the user. */
  hint?: string;
  /** Override for tests. */
  limit?: number;
}

export interface BuiltPrompt {
  text: string;
  fileCount: number;
  folderCount: number;
  /** Number of existing folders actually listed in the prompt (after trimming). */
  foldersListed: number;
  /** Deepest folder level kept (Infinity when nothing was trimmed). */
  keptDepth: number;
  trimmed: boolean;
  /** Human-readable warning to show in the UI, or null. */
  warning: string | null;
}

/** The fixed instruction text. `{ROOT}` is replaced with the root folder's name. */
export const PROMPT_TEMPLATE = `You are a file-organizing assistant. Organize the files listed below into the folder structure under the root folder "{ROOT}".

Rules:
- Prefer existing folders when they fit. You may create new folders (including nested subfolders) whenever that makes the structure clearer; just put them in "to" and they will be created.
- Use the file names, extensions, kinds and the existing folder names/hierarchy as context.
- Name things the way this user does. Study the existing folder and file names below and copy their style exactly: capitalization (e.g. "School Work" vs "school-work" vs "schoolWork"), spaces vs dashes vs underscores, language, abbreviations, numbering and date formats. New folder names and new file names must look like the user made them.
- Renaming is optional. If a file name is meaningless or doesn't describe the file (e.g. "IMG_2931", "download (3)", "untitled", "final_final2", random IDs), you may give it a clearer name with "rename". Keep names that already make sense. Keep the file extension. Never rename code files whose name matters to the program (e.g. Java/Kotlin/C# class files, package.json, build files) or folders that are projects.
- In "file", always use each name exactly as listed. Every listed item must appear exactly once in "moves".
- Items marked [folder] are moved as a whole; never move a folder into itself or one of its own subfolders.
- "to" is a folder path relative to the root, using "/" as separator. Use "" to leave an item in the root. No absolute paths, no drive letters, no "..".`;

export const OUTPUT_SPEC = `Reply with ONLY a JSON object, no commentary: {"moves":[{"file":"<exact name>","to":"<relative/folder/path>","rename":"<optional new name, omit to keep>","reason":"<few words>"}]}`;

/** Last path segment of a Windows or POSIX path. `C:\\` -> `C:`. */
export function rootName(root: string): string {
  const parts = root.split(/[\\/]+/).filter((p) => p.length > 0);
  return parts.length ? parts[parts.length - 1] : root || "root";
}

/** Make a name safe for the `name | kind | size` line format. */
export function escapeName(name: string): string {
  // Windows forbids | " and control chars in names, so this is defensive only.
  // eslint-disable-next-line no-control-regex
  if (/[|"\u0000-\u001f]/.test(name)) return JSON.stringify(name);
  return name;
}

function itemLine(e: Entry): string {
  const name = escapeName(e.name);
  if (e.isDir) return `${name} | [folder]`;
  return `${name} | ${kindOf(e.ext)} | ${formatSize(e.size)}`;
}

function depthOf(rel: string): number {
  return rel.split("/").length;
}

/** Indented tree from sorted relative folder paths, keeping folders up to `maxDepth` levels. */
function renderTree(folders: string[], maxDepth: number): { text: string; count: number } {
  const lines: string[] = [];
  for (const f of folders) {
    const d = depthOf(f);
    if (d > maxDepth) continue;
    const seg = f.slice(f.lastIndexOf("/") + 1);
    lines.push(`${"  ".repeat(d - 1)}- ${escapeName(seg)}/`);
  }
  return { text: lines.join("\n"), count: lines.length };
}

function compareFolders(a: string, b: string): number {
  // Sort segment-wise so children follow their parent directly.
  const as = a.split("/"), bs = b.split("/");
  const n = Math.min(as.length, bs.length);
  for (let i = 0; i < n; i++) {
    const x = as[i].toLowerCase(), y = bs[i].toLowerCase();
    if (x !== y) return x < y ? -1 : 1;
    if (as[i] !== bs[i]) return as[i] < bs[i] ? -1 : 1;
  }
  return as.length - bs.length;
}

function compose(
  name: string, treeText: string, treeNote: string, items: string, hint: string, hasFolders: boolean,
): string {
  const parts = [PROMPT_TEMPLATE.replace("{ROOT}", name)];
  const empty = hasFolders ? "(omitted - too many folders to list)" : "(none - the root has no subfolders)";
  parts.push(`Existing folders under "${name}"${treeNote}:\n${treeText || empty}`);
  parts.push(`Items to organize (one per line: name | kind | size; names in double quotes are JSON-escaped):\n${items}`);
  if (hint) parts.push(`User instructions:\n${hint}`);
  parts.push(OUTPUT_SPEC);
  return parts.join("\n\n") + "\n";
}

export function buildPrompt(input: PromptInput): BuiltPrompt {
  const limit = input.limit ?? PROMPT_CHAR_LIMIT;
  const name = rootName(input.root);
  const folders = input.tree.folders
    .map((f) => f.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter((f) => f.length > 0);
  // Include ancestors so the indented tree is always well-formed.
  const set = new Set<string>();
  for (const f of folders) {
    const segs = f.split("/");
    for (let i = 1; i <= segs.length; i++) set.add(segs.slice(0, i).join("/"));
  }
  const unique = Array.from(set).sort(compareFolders);
  const items = [...input.selected]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(itemLine)
    .join("\n");
  const hint = (input.hint ?? "").replace(/\r\n?/g, "\n").trim();
  const maxDepthAll = unique.reduce((m, f) => Math.max(m, depthOf(f)), 0);

  let keptDepth = maxDepthAll;
  let text = "";
  let listed = 0;
  for (;;) {
    const t = renderTree(unique, keptDepth);
    const trimmedNow = keptDepth < maxDepthAll;
    let note = "";
    if (trimmedNow && keptDepth > 0) note = ` (only the first ${keptDepth} level${keptDepth === 1 ? "" : "s"} shown to save space)`;
    else if (input.tree.truncated) note = " (list truncated - there are more folders than shown)";
    text = compose(name, t.text, note, items, hint, unique.length > 0);
    listed = t.count;
    if (text.length <= limit || keptDepth === 0) break;
    keptDepth--;
  }

  const trimmed = keptDepth < maxDepthAll;
  let warning: string | null = null;
  if (text.length > limit) {
    warning = `The prompt is ${text.length.toLocaleString()} characters, above the ~${limit.toLocaleString()} limit many chatbots accept. Consider selecting fewer files and sorting in batches.`;
  } else if (trimmed) {
    warning = keptDepth === 0
      ? "The folder tree was too large and was left out of the prompt to stay within ~120k characters."
      : `The folder tree was trimmed to ${keptDepth} level${keptDepth === 1 ? "" : "s"} to stay within ~120k characters.`;
  } else if (input.tree.truncated) {
    warning = "The folder tree is very large; only part of it is included.";
  }

  return {
    text,
    fileCount: input.selected.length,
    folderCount: unique.length,
    foldersListed: listed,
    keptDepth: trimmed ? keptDepth : Infinity,
    trimmed,
    warning,
  };
}

/** Normalized, ancestor-complete, segment-sorted relative folder list. */
export function normalizeFolders(folders: string[]): string[] {
  const set = new Set<string>();
  for (const raw of folders) {
    const f = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!f) continue;
    const segs = f.split("/");
    for (let i = 1; i <= segs.length; i++) set.add(segs.slice(0, i).join("/"));
  }
  return Array.from(set).sort(compareFolders);
}

/** Indented "- name/" tree text for a folder list, up to `maxDepth` levels. */
export function folderTreeText(folders: string[], maxDepth = Infinity): { text: string; count: number } {
  return renderTree(normalizeFolders(folders), maxDepth);
}
