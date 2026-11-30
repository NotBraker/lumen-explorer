// "Folder Options": the General and View tabs of Explorer's dialog, plus this app's own settings.

import { el } from "../ui/common";
import { modal } from "./dialogs";
import type { Settings } from "./state";

export interface OptionsCallbacks {
  apply(s: Partial<Settings>): void;
  applyToAllFolders(): void;
  resetFolders(): void;
  clearHistory(): void;
}

type Check = { key: keyof Settings; label: string };

export function openOptions(s: Settings, cb: OptionsCallbacks): void {
  const draft: Partial<Settings> = {};
  const val = <K extends keyof Settings>(k: K): Settings[K] => (k in draft ? (draft as Settings)[k] : s[k]);

  const check = ({ key, label }: Check) => {
    const i = el("input", { type: "checkbox" });
    i.checked = !!val(key);
    i.addEventListener("change", () => ((draft as Record<string, unknown>)[key] = i.checked));
    return el("label", { class: "opt-row" }, i, label);
  };
  const radio = (key: keyof Settings, options: [unknown, string][]) =>
    options.map(([v, label]) => {
      const i = el("input", { type: "radio", name: "opt-" + key });
      i.checked = val(key) === v;
      i.addEventListener("change", () => ((draft as Record<string, unknown>)[key] = v));
      return el("label", { class: "opt-row" }, i, label);
    });
  const select = (key: keyof Settings, options: [string, string][]) => {
    const sel = el("select", { class: "opt-select" }, ...options.map(([v, l]) => el("option", { value: v }, l)));
    sel.value = String(val(key));
    sel.addEventListener("change", () => ((draft as Record<string, unknown>)[key] = sel.value));
    return sel;
  };
  const group = (title: string, ...kids: Node[]) => el("fieldset", { class: "opt-group" }, el("legend", {}, title), ...kids);
  const button = (label: string, run: () => void) => {
    const b = el("button", { class: "btn small" }, label);
    b.addEventListener("click", run);
    return b;
  };

  const general = el("div", { class: "opt-page" },
    group("Open File Explorer to", select("openTo", [["home:", "Home"], ["thispc:", "This PC"]])),
    group("Click items as follows", ...radio("singleClick", [[true, "Single-click to open an item (point to select)"], [false, "Double-click to open an item (single-click to select)"]])),
    group("Privacy",
      check({ key: "showRecentFiles", label: "Show recently used files" }),
      el("div", { class: "opt-line" }, "Clear this app's recent folders and address history", button("Clear", () => cb.clearHistory()))),
    group("Startup", check({ key: "restoreTabs", label: "Restore previous folder windows and tabs" })),
  );

  const view = el("div", { class: "opt-page" },
    group("Folder views",
      el("div", { class: "opt-line" }, "Use this folder's view for every folder", button("Apply to Folders", () => cb.applyToAllFolders())),
      el("div", { class: "opt-line" }, "Forget the view remembered for each folder", button("Reset Folders", () => cb.resetFolders()))),
    group("Files and folders",
      check({ key: "fullPathTitle", label: "Display the full path in the title bar" }),
      ...radio("showHidden", [[false, "Don't show hidden files, folders, or drives"], [true, "Show hidden files, folders, and drives"]]),
      check({ key: "showExt", label: "Show file name extensions" }),
      check({ key: "showSystem", label: "Show protected operating system files" }),
      check({ key: "thumbs", label: "Show thumbnails instead of icons" }),
      check({ key: "checkboxes", label: "Use check boxes to select items" }),
      check({ key: "confirmDelete", label: "Display delete confirmation dialog" }),
      check({ key: "folderSizes", label: "Show folder sizes in the Size column" })),
    group("Navigation pane",
      check({ key: "navOn", label: "Show the navigation pane" }),
      check({ key: "expandToFolder", label: "Expand to open folder" })),
  );

  const lumen = el("div", { class: "opt-page" },
    group("Icons", ...radio("iconSet", [["windows", "Windows icons (same as File Explorer)"], ["lumen", "Lumen icons (colour-coded by file type)"]])),
    group("Properties", ...radio("nativeProps", [[true, "Windows Properties window"], [false, "Lumen quick properties"]])),
    group("Row height", ...radio("density", [[0, "Compact"], [1, "Normal"], [2, "Comfortable"]])),
  );

  const pages = [general, view, lumen];
  const tabs = ["General", "View", "Lumen"].map((t, i) => {
    const b = el("button", { class: "opt-tab", role: "tab" }, t);
    b.addEventListener("click", () => pick(i));
    return b;
  });
  const body = el("div", { class: "opt-body" });
  const pick = (i: number) => {
    tabs.forEach((t, k) => t.classList.toggle("on", k === i));
    body.replaceChildren(pages[i]);
  };
  pick(0);

  const ok = el("button", { class: "btn primary" }, "OK");
  const cancel = el("button", { class: "btn" }, "Cancel");
  const apply = el("button", { class: "btn" }, "Apply");
  const box = el("div", { class: "dlg opts", role: "dialog", "aria-modal": "true", "aria-label": "Folder Options" },
    el("div", { class: "dlg-title" }, "Folder Options"),
    el("div", { class: "opt-tabs", role: "tablist" }, ...tabs),
    body,
    el("div", { class: "dlg-actions" }, ok, cancel, apply),
  );
  const close = modal(box, (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  }, () => {});
  const commit = () => {
    if (Object.keys(draft).length) cb.apply({ ...draft });
  };
  ok.addEventListener("click", () => {
    commit();
    close();
  });
  apply.addEventListener("click", commit);
  cancel.addEventListener("click", () => close());
  ok.focus();
}
