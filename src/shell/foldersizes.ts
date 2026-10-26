// Lazy folder sizes: only folders currently on screen are measured, at most two walks at a
// time, and results are cached for the session (keyed case-insensitively).

import { api, type DirSize, type Entry } from "../api";
import { formatSize } from "../ui/common";
import { pathKey } from "./paths";

const CONCURRENCY = 2;
const CACHE_MAX = 20_000;

export class FolderSizes {
  /** null = the walk failed (don't retry this session). */
  private cache = new Map<string, DirSize | null>();
  private queue: string[] = [];
  private inflight = new Set<string>();
  private running = 0;

  constructor(private onResult: (path: string) => void) {}

  /** Known size, null if it failed, undefined if not measured yet. */
  get(path: string): DirSize | null | undefined {
    return this.cache.get(pathKey(path));
  }

  /** Bytes usable for sorting / totals (0 when unknown). */
  bytes(path: string): number {
    return this.cache.get(pathKey(path))?.bytes ?? 0;
  }

  text(path: string): string {
    const s = this.cache.get(pathKey(path));
    if (s === undefined) return this.inflight.has(pathKey(path)) ? "…" : "";
    if (s === null) return "";
    return (s.partial ? "≥ " : "") + formatSize(s.bytes);
  }

  /** Replaces pending work with the folders among `entries` (the visible ones). */
  want(entries: Entry[]): void {
    this.queue = [];
    for (const e of entries) {
      if (!e.isDir) continue;
      const k = pathKey(e.path);
      if (!this.cache.has(k) && !this.inflight.has(k)) this.queue.push(e.path);
    }
    this.pump();
  }

  /** Drops queued (not yet started) walks, e.g. on navigation. */
  cancel(): void {
    this.queue = [];
  }

  /** Stores a result computed elsewhere (Properties dialog). */
  put(path: string, s: DirSize): void {
    this.set(pathKey(path), s);
  }

  invalidate(path: string): void {
    this.cache.delete(pathKey(path));
  }

  private set(k: string, v: DirSize | null): void {
    this.cache.delete(k);
    this.cache.set(k, v);
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
  }

  private pump(): void {
    while (this.running < CONCURRENCY && this.queue.length) {
      const path = this.queue.shift()!;
      const k = pathKey(path);
      if (this.cache.has(k) || this.inflight.has(k)) continue;
      this.inflight.add(k);
      this.running++;
      api
        .dirSize(path)
        .then(
          (s) => this.set(k, s),
          () => this.set(k, null),
        )
        .finally(() => {
          this.inflight.delete(k);
          this.running--;
          this.onResult(path);
          this.pump();
        });
    }
  }
}
