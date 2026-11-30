// Framework-free self-check for prompt.ts. Not imported by the app (zero runtime cost);
// run ad hoc, e.g. `npx esbuild src/ai/prompt.selfcheck.ts --bundle --platform=node --format=esm --outfile=x.mjs`
// then `node -e "import('./x.mjs').then(m => console.log(m.selfCheckPrompt()))"`. Returns failure messages ([] = pass).
import type { Entry, FolderTree } from "../api";
import { buildPrompt, rootName } from "./prompt";

const file = (name: string, ext: string, size: number, isDir = false): Entry =>
  ({ name, path: "", isDir, size, modified: 0, ext, hidden: false, created: 0, accessed: 0, attrs: 0 });

export function selfCheckPrompt(): string[] {
  const fails: string[] = [];
  const check = (ok: boolean, msg: string) => { if (!ok) fails.push(msg); };
  const BS = "\\";
  const root = ["C:", "Users", "someone", "Downloads"].join(BS);
  const selected = [
    file("b|c.mp4", "mp4", 1234567),
    file("line\nbreak.txt", "txt", 10),
    file("Main.java", "java", 2048),
    file("Stuff", "", 0, true),
  ];
  const tree: FolderTree = { root, folders: ["School/Math", "Music", "School", "Code/java/proj1"], truncated: false };

  const a = buildPrompt({ root, tree, selected, hint: "group java" });
  const b = buildPrompt({
    root, tree: { ...tree, folders: [...tree.folders].reverse() }, selected: [...selected].reverse(), hint: "group java",
  });
  check(a.text === b.text, "output must not depend on input order");
  check(a.text.includes('"b|c.mp4" | video'), "names containing | must be JSON-quoted");
  check(a.text.includes('"line\\nbreak.txt" | text'), "names containing newlines must be escaped");
  check(a.text.includes("Stuff | [folder]"), "folders must be marked [folder]");
  check(!a.text.includes("someone") && !a.text.includes("Users"), "absolute path must not leak");
  check(a.text.includes('root folder "Downloads"'), "root name must be the last segment");
  check(a.text.includes("- Code/\n  - java/\n    - proj1/"), "ancestors must be synthesized and indented");
  check(a.text.includes("User instructions:\ngroup java"), "hint must be included");
  check(rootName("C:" + BS) === "C:", "drive root name");
  check(rootName("/home/x/") === "x", "posix root name");

  const deep: FolderTree = { root: "r", folders: ["A/B/C", "D"], truncated: false };
  const full = buildPrompt({ root: "r", tree: deep, selected: [] });
  const trimmed = buildPrompt({ root: "r", tree: deep, selected: [], limit: full.text.length - 1 });
  check(trimmed.trimmed && trimmed.keptDepth < 3, "tree must be trimmed under a reduced limit");
  check(!trimmed.text.includes("C/"), "deepest level must be dropped first");
  check(trimmed.warning !== null, "trimming must produce a warning");
  check(full.warning === null && !full.trimmed, "no warning when nothing is trimmed");
  return fails;
}
