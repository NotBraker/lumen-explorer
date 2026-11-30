// File operations with undo / redo (Ctrl+Z / Ctrl+Y). Copying, moving and deleting go through
// Windows' own engine, so progress, conflict and permission dialogs are the system ones.

import { api, type FileOpResult } from "../api";
import { basename, dirname } from "./paths";

interface Step {
  label: string;
  undo(): Promise<void>;
  redo(): Promise<void>;
}

const MAX = 50;

function check(r: FileOpResult): void {
  if (r.failed.length) throw r.failed.map((f) => (f.item ? `${basename(f.item)}: ${f.error}` : f.error)).slice(0, 4).join("\n");
}

export class Ops {
  private undoStack: Step[] = [];
  private redoStack: Step[] = [];

  /** `changed` runs after every undo / redo. */
  constructor(private changed: () => void) {}

  get undoLabel(): string | null {
    return this.undoStack[this.undoStack.length - 1]?.label ?? null;
  }
  get redoLabel(): string | null {
    return this.redoStack[this.redoStack.length - 1]?.label ?? null;
  }

  private push(s: Step): void {
    this.undoStack.push(s);
    if (this.undoStack.length > MAX) this.undoStack.shift();
    this.redoStack = [];
  }

  async undo(): Promise<string | null> {
    const s = this.undoStack.pop();
    if (!s) return null;
    try {
      await s.undo();
      this.redoStack.push(s);
    } finally {
      this.changed();
    }
    return s.label;
  }

  async redo(): Promise<string | null> {
    const s = this.redoStack.pop();
    if (!s) return null;
    try {
      await s.redo();
      this.undoStack.push(s);
    } finally {
      this.changed();
    }
    return s.label;
  }

  async copy(paths: string[], dest: string): Promise<FileOpResult> {
    const r = await api.fileOp("copy", paths.map((from) => ({ from, dest })));
    this.noteCreated("Copy", r.done.map((d) => d.to), async () => (await api.fileOp("copy", paths.map((from) => ({ from, dest })))).done.map((d) => d.to));
    return r;
  }

  async move(paths: string[], dest: string): Promise<FileOpResult> {
    const r = await api.fileOp("move", paths.map((from) => ({ from, dest })));
    this.noteMoved("Move", r.done);
    return r;
  }

  async recycle(paths: string[], confirm: boolean): Promise<FileOpResult> {
    const r = await api.fileOp("recycle", paths.map((from) => ({ from })), confirm);
    let bin = r.done.map((d) => d.to).filter((t) => /\\\$recycle\.bin\\/i.test(t));
    const originals = r.done.map((d) => d.from);
    if (bin.length) {
      this.push({
        label: "Delete",
        undo: async () => {
          await api.recycleRestore(bin);
        },
        redo: async () => {
          const again = await api.fileOp("recycle", originals.map((from) => ({ from })));
          check(again);
          bin = again.done.map((d) => d.to);
        },
      });
    }
    return r;
  }

  /** Permanent: Windows asks first, and there is no undo. */
  erase(paths: string[]): Promise<FileOpResult> {
    return api.fileOp("delete", paths.map((from) => ({ from })));
  }

  async rename(path: string, name: string): Promise<string> {
    const to = await api.renameEntry(path, name);
    this.push({
      label: "Rename",
      undo: async () => {
        await api.renameEntry(to, basename(path));
      },
      redo: async () => {
        await api.renameEntry(path, name);
      },
    });
    return to;
  }

  /** New items (new folder, shortcut, zip, extracted folder…): undo sends them to the Recycle Bin. */
  noteCreated(label: string, paths: string[], redo?: () => Promise<string[]>): void {
    let now = paths.filter(Boolean);
    if (!now.length) return;
    let bin: string[] = [];
    this.push({
      label,
      undo: async () => {
        const r = await api.fileOp("recycle", now.map((from) => ({ from })));
        check(r);
        bin = r.done.map((d) => d.to);
      },
      redo: async () => {
        now = redo ? await redo() : await api.recycleRestore(bin);
      },
    });
  }

  private noteMoved(label: string, done: { from: string; to: string }[]): void {
    if (!done.length) return;
    const go = async (list: { from: string; to: string }[], back: boolean) => {
      check(await api.fileOp("move", list.map((d) => {
        const [src, dst] = back ? [d.to, d.from] : [d.from, d.to];
        return { from: src, dest: dirname(dst), name: basename(dst) };
      })));
    };
    this.push({ label, undo: () => go(done, true), redo: () => go(done, false) });
  }
}
