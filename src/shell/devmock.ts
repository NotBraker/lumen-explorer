// DEV ONLY: fake backend so the shell can be previewed in a plain browser (`npx vite`).
// Imported dynamically from main.ts behind `import.meta.env.DEV && !__TAURI_INTERNALS__`,
// so it is tree-shaken out of production builds.

import { mockConvertFileSrc, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import type { DirListing, DirSize, Entry, Place, Properties } from "../api";

/** Files added by `__devBump()` (simulates changes for the live-refresh watcher). */
let bumped = 0;
let clip = { paths: [] as string[], cut: false };
let watched = "";

const HOME = "C:\\Users\\dev";
const EXTS = ["mp4", "mkv", "mp3", "flac", "png", "jpg", "java", "ts", "rs", "txt", "md", "pdf", "docx", "zip", "exe", "ttf", "glb", ""];
const DAY = 86_400_000;

function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function join(dir: string, name: string): string {
  return dir.endsWith("\\") ? dir + name : dir + "\\" + name;
}

function parentOf(p: string): string | null {
  if (/^[A-Za-z]:\\?$/.test(p)) return null;
  const i = p.lastIndexOf("\\");
  const d = p.slice(0, i);
  return /^[A-Za-z]:$/.test(d) ? d + "\\" : d;
}

function listing(path: string, showHidden: boolean): DirListing {
  const r = rng(hash(path.toLowerCase()));
  const entries: Entry[] = [];
  const big = /big/i.test(path);
  const nDirs = big ? 40 : 6 + Math.floor(r() * 8);
  const nFiles = big ? 100_000 : 20 + Math.floor(r() * 60);
  const dirNames = ["Projects", "Big folder (100k)", "Photos", "Locked", "Slow network share", "Music", "Archive 2019", "src", "assets", "notes", "Videos", "Temp"];
  const now = Date.now();
  for (let i = 0; i < nDirs; i++) {
    const name = i < dirNames.length ? dirNames[i] : `Folder ${i}`;
    entries.push({ name, path: join(path, name), isDir: true, size: 0, modified: now - Math.floor(r() * 400) * DAY, ext: "", hidden: false, created: now - 500 * DAY, accessed: now, attrs: 32 });
  }
  for (let i = 0; i < nFiles; i++) {
    const ext = EXTS[Math.floor(r() * EXTS.length)];
    const name = `${["report", "IMG", "track", "clip", "Main", "notes", "data", "build"][i % 8]}_${i + 1}${ext ? "." + ext : ""}`;
    const hidden = i % 37 === 0;
    if (hidden && !showHidden) continue;
    entries.push({
      name,
      path: join(path, name),
      isDir: false,
      size: Math.floor(r() ** 4 * 3e9),
      modified: now - Math.floor(r() * r() * 900 * DAY),
      ext,
      hidden,
      created: now - 400 * DAY,
      accessed: now,
      attrs: hidden ? 34 : 32,
    });
  }
  if (path.toLowerCase() === watched.toLowerCase()) {
    for (let i = 1; i <= bumped; i++) {
      const name = `new_file_${i}.txt`;
      entries.push({ name, path: join(path, name), isDir: false, size: i * 1000, modified: now, ext: "txt", hidden: false, created: now - 500 * DAY, accessed: now, attrs: 32 });
    }
  }
  return { path, parent: parentOf(path), entries };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

mockWindows("main");
mockConvertFileSrc("windows");
// dev console helper: add a file to the watched folder and fire "dir-changed"
(window as unknown as { __devBump: () => void }).__devBump = () => {
  bumped++;
  void emit("dir-changed", { path: watched });
};

mockIPC(async (cmd, payload) => {
  const a = (payload ?? {}) as Record<string, unknown>;
  switch (cmd) {
    case "list_places": {
      const places: Place[] = [
        { name: "Home", path: HOME, kind: "home" },
        { name: "Desktop", path: HOME + "\\Desktop", kind: "desktop" },
        { name: "Documents", path: HOME + "\\Documents", kind: "documents" },
        { name: "Downloads", path: HOME + "\\Downloads", kind: "downloads" },
        { name: "Pictures", path: HOME + "\\Pictures", kind: "pictures" },
        { name: "Music", path: HOME + "\\Music", kind: "music" },
        { name: "Videos", path: HOME + "\\Videos", kind: "videos" },
        { name: "Local Disk (C:)", path: "C:\\", kind: "drive" },
        { name: "Data (D:)", path: "D:\\", kind: "drive" },
      ];
      return places;
    }
    case "list_dir": {
      const path = String(a.path);
      if (/locked/i.test(path)) throw "Access is denied. (os error 5)";
      if (/slow/i.test(path)) await sleep(900);
      return listing(path, !!a.showHidden);
    }
    case "search_names": {
      await sleep(300);
      const q = String(a.query).toLowerCase();
      const root = String(a.root);
      const out: Entry[] = [];
      for (const sub of ["", "Projects", "Photos/2024", "src/deep/nested"]) {
        for (const e of listing(sub ? join(root, sub.replace(/\//g, "\\")) : root, false).entries) if (e.name.toLowerCase().includes(q)) out.push(e);
      }
      return out.slice(0, Number(a.maxResults) || 2000);
    }
    case "create_folder":
      return join(String(a.parent), String(a.name));
    case "rename_entry": {
      const p = String(a.path);
      return join(parentOf(p) ?? p, String(a.newName));
    }
    case "delete_to_trash":
      await sleep(150);
      return { done: (a.paths as string[]).length, failed: [] };
    case "file_op": {
      await sleep(150);
      const items = a.items as { from: string; dest?: string; name?: string }[];
      return { done: items.map((i) => ({ from: i.from, to: join(i.dest ?? HOME, i.name ?? i.from.split("\\").pop()!) })), failed: [], aborted: false };
    }
    case "clip_set":
      clip = { paths: a.paths as string[], cut: !!a.cut };
      return null;
    case "clip_get":
      return clip;
    case "type_names":
      return (a.exts as string[]).map((x) => ({ "/": "File folder", "": "File", txt: "Text Document", png: "PNG File", jpg: "JPG File", exe: "Application", zip: "Compressed (zipped) Folder", pdf: "PDF Document", md: "Markdown Source File", mp4: "MP4 Video" } as Record<string, string>)[x] ?? x.toUpperCase() + " File");
    case "home_items": {
      const l = listing(HOME, false).entries;
      const named = ["Desktop", "Downloads", "Documents", "Pictures", "Music", "Videos"].map((n) => ({ entry: { ...l[0], name: n, path: HOME + "\\" + n }, pinned: true }));
      return [...named, ...l.filter((e) => !e.isDir).slice(0, 12).map((entry) => ({ entry, pinned: false }))];
    }
    case "drives":
      return [{ path: "C:\\", kind: "Local Disk", fs: "NTFS", total: 999e9, free: 101e9 }, { path: "D:\\", kind: "Local Disk", fs: "NTFS", total: 2e12, free: 63e9 }];
    case "item_details":
      return [{ label: "Date created", value: "1/2/2026 3:04 PM" }, { label: "Dimensions", value: "1920 x 1080" }];
    case "item_props":
      return (a.paths as string[]).map(() => (a.names as string[]).map(() => "1920 x 1080"));
    case "recycle_list":
      return listing(HOME, false).entries.slice(6, 20).map((entry) => ({ entry: { ...entry, path: "C:\\$Recycle.Bin\\S-1\\$R" + entry.name }, original: entry.path, deleted: Date.now() }));
    case "new_templates":
      return [{ ext: "bmp", name: "Bitmap image" }, { ext: "rtf", name: "Rich Text Document" }, { ext: "txt", name: "Text Document" }];
    case "open_with_list":
      return [{ name: "Notepad", id: "notepad" }, { name: "Paint", id: "mspaint" }];
    case "resolve_input":
      return /\.[a-z0-9]{2,4}$/i.test(String(a.text)) ? { path: HOME, file: String(a.text), launched: false } : { path: String(a.text), file: null, launched: false };
    case "system_look":
      return { build: 22631, accentDark: "#60cdff", accentLight: "#005fb8" };
    case "recycle_restore":
    case "shell_list":
    case "create_shortcuts":
      return [];
    case "create_file":
      return join(String(a.parent), String(a.name));
    case "startup_path":
    case "link_target":
      return null;
    case "undo_last":
      return { done: 0, failed: [] };
    case "watch_dir":
      watched = String(a.path);
      return null;
    case "unwatch_dir":
      watched = "";
      return null;
    case "dir_size": {
      const r = rng(hash(String(a.path)));
      await sleep(200 + r() * 600);
      if (/locked/i.test(String(a.path))) throw "Access is denied. (os error 5)";
      const s: DirSize = { bytes: Math.floor(r() ** 3 * 5e10), files: Math.floor(r() * 5000), dirs: Math.floor(r() * 300), partial: r() < 0.15 };
      return s;
    }
    case "properties": {
      const p = String(a.path);
      const r = rng(hash(p));
      const now = Date.now();
      const props: Properties = {
        path: p, name: p.split("\\").pop() || p, isDir: !/\.[a-z0-9]+$/i.test(p), size: Math.floor(r() * 1e8),
        created: now - Math.floor(r() * 900) * DAY, modified: now - Math.floor(r() * 90) * DAY, accessed: now - Math.floor(r() * 5) * DAY,
        readonly: r() < 0.2, hidden: r() < 0.1, system: false,
      };
      return props;
    }
    case "open_terminal":
    case "open_in_vscode":
      console.info("[devmock]", cmd, a);
      if (/locked/i.test(String(a.path))) throw "not found on PATH";
      return null;
    case "find_duplicates":
      await sleep(500);
      return { groups: [], scanned: 0, wasted: 0, truncated: false };
    case "disk_usage":
      await sleep(500);
      return { name: String(a.root), path: String(a.root), size: 0, isDir: true, children: [] };
    case "batch_rename":
      return { done: (a.items as unknown[]).length, failed: [] };
    case "list_zip":
      return { entries: [], totalSize: 0, truncated: false };
    case "plugin:opener|open_path":
    case "plugin:opener|reveal_item_in_dir":
      console.info("[devmock]", cmd, a);
      return null;
    default:
      if (cmd.startsWith("plugin:window|")) return /is_/.test(cmd) ? false : null;
      console.warn("[devmock] unhandled", cmd, a);
      throw `devmock: ${cmd} not mocked`;
  }
}, { shouldMockEvents: true });
console.info("[devmock] fake backend installed");
