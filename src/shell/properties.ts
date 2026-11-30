// Properties dialog (Alt+Enter): details for one item, or count + total size for a selection.

import { api, type DirSize, type Entry } from "../api";
import { kindOf, KIND_LABEL } from "../kinds";
import { el, errMsg, formatDate, formatSize } from "../ui/common";
import { entryIcon, iconEl } from "../ui/icons";
import { modal } from "./dialogs";
import type { FolderSizes } from "./foldersizes";
import { dirname, samePath } from "./paths";

function typeLabel(e: Entry): string {
  if (e.isDir) return "File folder";
  const k = kindOf(e.ext);
  const kind = KIND_LABEL[k].replace(/s$/, "");
  return e.ext ? `${e.ext.toUpperCase()} file · ${kind}` : kind;
}

function bytesLong(b: number, partial = false): string {
  return `${partial ? "at least " : ""}${formatSize(b)}  (${b.toLocaleString()} bytes)`;
}

function contains(s: DirSize): string {
  return `${s.files.toLocaleString()} file${s.files === 1 ? "" : "s"}, ${s.dirs.toLocaleString()} folder${s.dirs === 1 ? "" : "s"}${s.partial ? " (incomplete)" : ""}`;
}

/** Shows the dialog. Folder sizes are computed on demand and stored in `sizes`. */
export function showProperties(entries: Entry[], sizes: FolderSizes): void {
  if (!entries.length) return;
  let closed = false;
  const grid = el("div", { class: "props-grid" });
  const row = (label: string, value: string | Node = "") => {
    const v = el("div", { class: "props-v" }, value);
    grid.append(el("div", { class: "props-k" }, label), v);
    return v;
  };
  const set = (cell: HTMLElement, text: string) => {
    if (!closed) cell.textContent = text;
  };
  const sep = () => grid.append(el("div", { class: "props-sep" }));

  const one = entries.length === 1 ? entries[0] : null;
  const title = one ? one.name : `${entries.length.toLocaleString()} items`;
  const head = el(
    "div",
    { class: "props-head" },
    el("span", { class: "props-icon" }, one ? entryIcon(one, 32) : iconEl("i-file")),
    el("div", { class: "props-name", title }, title),
  );

  if (one) {
    row("Type", typeLabel(one));
    row("Location", dirname(one.path) || one.path).classList.add("selectable");
    const size = row("Size", one.isDir ? "Calculating…" : bytesLong(one.size));
    const cont = one.isDir ? row("Contains", "Calculating…") : null;
    sep();
    const created = row("Created", "…");
    const modified = row("Modified", formatDate(one.modified) || "—");
    const accessed = row("Accessed", "…");
    sep();
    const attrs = row("Attributes", "…");
    api.properties(one.path).then(
      (p) => {
        set(created, formatDate(p.created) || "—");
        set(modified, formatDate(p.modified) || "—");
        set(accessed, formatDate(p.accessed) || "—");
        if (!one.isDir) set(size, bytesLong(p.size));
        if (closed) return;
        const flag = (on: boolean, label: string) =>
          el("label", { class: "props-flag" + (on ? " on" : "") }, el("input", { type: "checkbox", disabled: true, checked: on }), label);
        attrs.replaceChildren(flag(p.readonly, "Read-only"), flag(p.hidden, "Hidden"), flag(p.system, "System"));
      },
      (e) => {
        set(created, "—");
        set(accessed, "—");
        set(attrs, `Unavailable: ${errMsg(e)}`);
      },
    );
    if (one.isDir) {
      api.dirSize(one.path).then(
        (s) => {
          sizes.put(one.path, s);
          set(size, bytesLong(s.bytes, s.partial));
          if (cont) set(cont, contains(s));
        },
        (e) => {
          set(size, `Unavailable: ${errMsg(e)}`);
          if (cont) set(cont, "—");
        },
      );
    }
  } else {
    const files = entries.filter((e) => !e.isDir);
    const dirs = entries.filter((e) => e.isDir);
    row("Contains", `${files.length.toLocaleString()} file${files.length === 1 ? "" : "s"}, ${dirs.length.toLocaleString()} folder${dirs.length === 1 ? "" : "s"}`);
    const loc = dirname(entries[0].path);
    row("Location", entries.every((e) => samePath(dirname(e.path), loc)) ? loc : "Various folders");
    let bytes = 0;
    for (const f of files) bytes += f.size;
    const total = row("Total size", dirs.length ? "Calculating…" : bytesLong(bytes));
    if (dirs.length) {
      let partial = false;
      let nFiles = files.length;
      let nDirs = dirs.length;
      let pending = dirs.length;
      const queue = dirs.slice();
      const done = () => {
        if (--pending > 0) {
          set(total, `${formatSize(bytes)} so far… (${dirs.length - pending}/${dirs.length} folders)`);
          return;
        }
        set(total, bytesLong(bytes, partial));
        if (!closed) row("Including", `${nFiles.toLocaleString()} files, ${nDirs.toLocaleString()} folders in total`);
      };
      const worker = async () => {
        while (queue.length && !closed) {
          const d = queue.shift()!;
          const known = sizes.get(d.path);
          try {
            const s = known ?? (await api.dirSize(d.path));
            if (!known) sizes.put(d.path, s);
            bytes += s.bytes;
            nFiles += s.files;
            nDirs += s.dirs;
            partial ||= s.partial;
          } catch {
            partial = true;
          }
          done();
        }
      };
      void worker();
      void worker();
    }
  }

  const ok = el("button", { class: "btn primary" }, "Close");
  const box = el(
    "div",
    { class: "dlg props", role: "dialog", "aria-modal": "true", "aria-label": `Properties of ${title}` },
    head,
    grid,
    el("div", { class: "dlg-actions" }, ok),
  );
  const close = modal(
    box,
    (e) => {
      if (e.key === "Escape" || e.key === "Enter") {
        e.preventDefault();
        close();
      }
    },
    () => (closed = true),
  );
  ok.addEventListener("click", () => close());
  ok.focus();
}
