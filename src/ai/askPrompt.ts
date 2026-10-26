// Pure prompt builder for "Ask AI". No DOM; names only, never full paths.
import type { Entry, FolderTree } from "../api";
import { kindOf } from "../kinds";
import { formatSize } from "../ui/common";
import { escapeName, folderTreeText, rootName, PROMPT_CHAR_LIMIT } from "./prompt";

export const ASK_MAX_FILES = 20;
export const ASK_MAX_FILE_BYTES = 20 * 1024;
export const ASK_MAX_TOTAL_BYTES = 120 * 1024;

export const QUICK_QUESTIONS = [
  "Summarize what's here",
  "What can I delete?",
  "Suggest a better folder structure",
  "Which files are duplicates or versions of each other?",
  "Explain these code files",
];

export interface AskFile {
  name: string;
  text: string;
  truncated: boolean;
}

export interface AskInput {
  root: string;
  tree: FolderTree | null;
  selected: Entry[];
  question: string;
  /** Contents of small text files (only when the user opted in). */
  files?: AskFile[];
  /** Tree depth limit used for trimming (default: all). */
  limit?: number;
}

export interface AskPrompt {
  text: string;
  warning: string | null;
}

function isoDate(ms: number): string {
  if (!ms) return "unknown";
  const d = new Date(ms);
  const p2 = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** Selected entries eligible for "Include file contents" (empty when the selection doesn't qualify). */
export function contentEligible(selected: Entry[]): Entry[] {
  const files = selected.filter((e) => !e.isDir && (kindOf(e.ext) === "code" || kindOf(e.ext) === "text"));
  if (!files.length || files.length > ASK_MAX_FILES) return [];
  if (files.some((e) => e.size > ASK_MAX_FILE_BYTES)) return [];
  if (files.reduce((s, e) => s + e.size, 0) > ASK_MAX_TOTAL_BYTES) return [];
  return files;
}

/** Fence longer than any backtick run inside `text`. */
export function fenceFor(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

function itemLine(e: Entry): string {
  const name = escapeName(e.name);
  if (e.isDir) return `${name} | folder | - | ${isoDate(e.modified)}`;
  return `${name} | ${kindOf(e.ext)}${e.ext ? ` (.${e.ext})` : ""} | ${formatSize(e.size)} | ${isoDate(e.modified)}`;
}

function langOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

export function buildAskPrompt(input: AskInput): AskPrompt {
  const limit = input.limit ?? PROMPT_CHAR_LIMIT;
  const name = rootName(input.root);
  const folders = input.tree?.folders ?? [];
  const question = input.question.replace(/\r\n?/g, "\n").trim() || "(no question given — give a short overview of these files)";
  const items = [...input.selected]
    .sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(itemLine).join("\n");

  const contents = (input.files ?? []).map((f) => {
    const fence = fenceFor(f.text);
    return `${escapeName(f.name)}${f.truncated ? " (truncated)" : ""}:\n${fence}${langOf(f.name)}\n${f.text.replace(/\s+$/, "")}\n${fence}`;
  }).join("\n\n");

  const compose = (treeText: string, note: string) => {
    const parts = [
      `I'm looking at files in a folder named "${name}" on my computer and have a question about them.`,
      `Folder structure under "${name}"${note}:\n${treeText || (folders.length ? "(omitted - too large)" : "(no subfolders)")}`,
      input.selected.length
        ? `Selected items (name | kind | size | modified):\n${items}`
        : "No items are selected; the question is about the folder as a whole.",
    ];
    if (contents) parts.push(`Contents of the selected text files:\n\n${contents}`);
    parts.push(`My question:\n${question}`);
    parts.push("Answer concisely and practically. When you refer to a file or folder, use its exact name as listed above. If something can't be known from names and metadata alone, say so briefly instead of guessing.");
    return parts.join("\n\n") + "\n";
  };

  const maxDepth = folderTreeText(folders).text.split("\n").reduce((m, l) => Math.max(m, (l.match(/^ */)?.[0].length ?? 0) / 2 + 1), 0);
  let depth = maxDepth;
  let text = "";
  for (;;) {
    const t = folderTreeText(folders, depth);
    const trimmed = depth < maxDepth;
    const note = trimmed && depth > 0 ? ` (first ${depth} level${depth === 1 ? "" : "s"})` : input.tree?.truncated ? " (partial - large tree)" : "";
    text = compose(t.text, note);
    if (text.length <= limit || depth <= 0) break;
    depth--;
  }
  let warning: string | null = null;
  if (text.length > limit) warning = `The prompt is ${text.length.toLocaleString()} characters — above what many chatbots accept. Select fewer items or leave out file contents.`;
  else if (depth < maxDepth) warning = depth === 0 ? "The folder tree was left out to keep the prompt short." : `The folder tree was trimmed to ${depth} levels.`;
  return { text, warning };
}
