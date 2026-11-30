// Tiny shared UI helpers. No framework: everything is plain DOM.

type Attrs = Record<string, string | number | boolean | EventListener | undefined>;

/** `el("button", { class: "btn", onclick: fn }, "Label")` */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = String(v);
    else if (v === true) node.setAttribute(k, "");
    else node.setAttribute(k, String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  // three significant digits, cut off rather than rounded, as Windows shows sizes
  const digits = v < 10 ? 2 : v < 100 ? 1 : 0;
  const f = 10 ** digits;
  return `${(Math.floor(v * f) / f).toFixed(i === 0 && v === Math.floor(v) ? 0 : digits)} ${units[i]}`;
}

const dateFmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
export function formatDate(ms: number): string {
  return ms > 0 ? dateFmt.format(ms).replace(",", "").replace(/\u202f/g, " ") : "";
}

/** Details-view size, as Explorer shows it: whole KB, rounded up. */
export function formatKB(bytes: number): string {
  return `${Math.ceil(bytes / 1024).toLocaleString()} KB`;
}

/** A Segoe Fluent Icons glyph (the icon font Windows ships with). */
export function fl(code: string, cls = ""): HTMLSpanElement {
  return el("span", { class: cls ? `fl ${cls}` : "fl", "aria-hidden": "true" }, code);
}

let toastHost: HTMLElement | null = null;
export function toast(message: string, kind: "info" | "ok" | "error" = "info", ms = 3500): void {
  if (!toastHost) {
    toastHost = el("div", { class: "toast-host" });
    document.body.append(toastHost);
  }
  const t = el("div", { class: `toast toast-${kind}` }, message);
  toastHost.append(t);
  setTimeout(() => t.remove(), ms);
}

/** Copy text; falls back to execCommand when the async clipboard is unavailable. */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = el("textarea", { style: "position:fixed;opacity:0" });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

export function errMsg(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}
