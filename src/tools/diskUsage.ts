// Disk usage: squarified treemap on a canvas + sorted child list. Drill down by clicking folders.
import { api, type UsageNode } from "../api";
import { kindOf, type Kind } from "../kinds";
import { el, errMsg, formatSize, toast } from "../ui/common";
import { iconEl, iconId } from "../ui/icons";
import { button, openModal, spinner } from "./modal";
import { rootName } from "../ai/prompt";

interface Rect {
  node: UsageNode;
  /** Direct child of the current node this rect belongs to. */
  top: UsageNode;
  parent: UsageNode;
  x: number; y: number; w: number; h: number;
}

const KIND_COLOR: Record<Kind, string> = {
  folder: "#3f5277", video: "#c4524b", audio: "#d18b2f", image: "#3f9a6f", code: "#3f74cc", text: "#6a7d99",
  document: "#b14f87", archive: "#9c7a35", executable: "#7559c2", font: "#2f98a6", model3d: "#b39222",
  game: "#5c9e3c", other: "#5f6878",
};
const FOLDER_DEPTH = ["#34476b", "#2c5a7a", "#3d4f86", "#2f6474"];
const REST_COLOR = "#4a505b";
const HEADER = 16;

const extOf = (name: string) => {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
};
const kids = (n: UsageNode): UsageNode[] => (n.children ?? []).filter((c) => c.size > 0);
const isRest = (n: UsageNode) => n.path === "";

function colorFor(n: UsageNode, depth: number): string {
  if (isRest(n)) return REST_COLOR;
  if (n.isDir) return FOLDER_DEPTH[depth % FOLDER_DEPTH.length];
  return KIND_COLOR[kindOf(extOf(n.name))];
}

/** Squarified treemap layout (Bruls et al.). `nodes` sorted by size descending. */
function squarify(nodes: UsageNode[], x: number, y: number, w: number, h: number): { node: UsageNode; x: number; y: number; w: number; h: number }[] {
  const out: { node: UsageNode; x: number; y: number; w: number; h: number }[] = [];
  const total = nodes.reduce((s, n) => s + n.size, 0);
  if (total <= 0 || w < 1 || h < 1) return out;
  const scale = (w * h) / total;
  const areas = nodes.map((n) => n.size * scale);
  const worst = (sum: number, min: number, max: number, s: number) => Math.max((s * s * max) / (sum * sum), (sum * sum) / (s * s * min));
  let i = 0;
  while (i < areas.length) {
    const s = Math.min(w, h);
    let sum = areas[i], min = areas[i], max = areas[i];
    let cur = worst(sum, min, max, s);
    let j = i + 1;
    while (j < areas.length) {
      const a = areas[j];
      const nsum = sum + a, nmin = Math.min(min, a), nmax = Math.max(max, a);
      const nw = worst(nsum, nmin, nmax, s);
      if (nw > cur) break;
      sum = nsum; min = nmin; max = nmax; cur = nw; j++;
    }
    if (w >= h) {
      const cw = sum / h;
      let cy = y;
      for (let k = i; k < j; k++) { const rh = areas[k] / cw; out.push({ node: nodes[k], x, y: cy, w: cw, h: rh }); cy += rh; }
      x += cw; w -= cw;
    } else {
      const rh = sum / w;
      let cx = x;
      for (let k = i; k < j; k++) { const cw = areas[k] / rh; out.push({ node: nodes[k], x: cx, y, w: cw, h: rh }); cx += cw; }
      y += rh; h -= rh;
    }
    i = j;
  }
  return out;
}

export function openDiskUsage(root: string, navigate: (path: string) => void): void {
  const m = openModal({ title: "Disk usage", glyph: "📊", sub: rootName(root), cls: "tl-wide tl-tall" });
  let stack: UsageNode[] = [];
  let rects: Rect[] = [];
  let hover: Rect | null = null;
  let loading = false;
  let raf = 0;
  let ro: ResizeObserver | null = null;
  let reqToken = 0;

  const crumbs = el("nav", { class: "tl-crumbs", "aria-label": "Folder path" });
  const canvas = el("canvas", { class: "tl-tm-canvas", "aria-label": "Treemap", role: "img" });
  const tip = el("div", { class: "tl-tm-tip", role: "tooltip" });
  tip.hidden = true;
  const busyMask = el("div", { class: "tl-tm-busy" }, el("span", { class: "ai-spinner" }), "Loading…");
  busyMask.hidden = true;
  const stage = el("div", { class: "tl-tm-stage" }, canvas, tip, busyMask);
  const side = el("div", { class: "tl-tm-side" });
  const legend = el("div", { class: "tl-tm-legend" });

  m.onClose(() => {
    reqToken++;
    cancelAnimationFrame(raf);
    ro?.disconnect(); ro = null;
    canvas.width = 0; canvas.height = 0;
    stack = []; rects = []; hover = null;
  });

  const current = () => stack[stack.length - 1];

  function theme() {
    const cs = getComputedStyle(m.modal);
    return { bg: cs.getPropertyValue("--panel-2").trim() || "#1d212a", border: cs.getPropertyValue("--panel").trim() || "#161920" };
  }

  // ---------- drawing ----------
  function schedule() {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(draw);
  }

  function draw() {
    if (m.closed) return;
    const node = current();
    const cssW = stage.clientWidth, cssH = stage.clientHeight;
    if (!node || cssW < 2 || cssH < 2) return;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr);
    if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const t = theme();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, 0, cssW, cssH);
    ctx.textBaseline = "top";

    rects = [];
    const depth0 = stack.length - 1;
    const level1 = squarify(kids(node), 0, 0, cssW, cssH);
    for (const r of level1) {
      const rect: Rect = { ...r, top: r.node, parent: node };
      rects.push(rect);
      paint(ctx, rect, depth0 + 1, t.border);
      const inner = kids(r.node);
      if (r.node.isDir && inner.length && r.w > 60 && r.h > 44) {
        const sub = squarify(inner, r.x + 2, r.y + HEADER, r.w - 4, r.h - HEADER - 2);
        for (const s of sub) {
          const sr: Rect = { ...s, top: r.node, parent: r.node };
          rects.push(sr);
          paint(ctx, sr, depth0 + 2, t.border);
        }
      }
    }
    if (hover) {
      const h = rects.find((r) => r.node === hover!.node);
      if (h) {
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.strokeRect(h.x + 1, h.y + 1, Math.max(0, h.w - 2), Math.max(0, h.h - 2));
        if (h.top !== h.node) {
          const top = rects.find((r) => r.node === h.top);
          if (top) { ctx.strokeStyle = "rgba(255,255,255,0.45)"; ctx.lineWidth = 1; ctx.strokeRect(top.x + 0.5, top.y + 0.5, top.w - 1, top.h - 1); }
        }
      }
    }
    if (!level1.length) {
      ctx.fillStyle = "rgba(160,170,190,0.8)";
      ctx.font = "13px Segoe UI, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(node.size > 0 ? "Nothing more to show here" : "This folder is empty", cssW / 2, cssH / 2 - 7);
      ctx.textAlign = "left";
    }
  }

  function paint(ctx: CanvasRenderingContext2D, r: Rect, depth: number, border: string) {
    if (r.w < 0.5 || r.h < 0.5) return;
    ctx.fillStyle = colorFor(r.node, depth);
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(0, r.w - 1), Math.max(0, r.h - 1));
    if (r.w < 36 || r.h < 14) return;
    const nested = r.node.isDir && kids(r.node).length && r.w > 60 && r.h > 44 && r.parent === current();
    ctx.font = `${nested ? "600 " : ""}11.5px Segoe UI, sans-serif`;
    ctx.fillStyle = "rgba(255,255,255,0.94)";
    const label = fit(ctx, r.node.name, r.w - 8);
    if (label) ctx.fillText(label, r.x + 4, r.y + 2);
    if (!nested && r.h > 30) {
      ctx.font = "10.5px Segoe UI, sans-serif";
      ctx.fillStyle = "rgba(255,255,255,0.7)";
      const s = fit(ctx, formatSize(r.node.size), r.w - 8);
      if (s) ctx.fillText(s, r.x + 4, r.y + 16);
    }
  }

  function fit(ctx: CanvasRenderingContext2D, text: string, max: number): string {
    if (max < 12) return "";
    if (ctx.measureText(text).width <= max) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + "…").width <= max) lo = mid; else hi = mid - 1;
    }
    return lo > 0 ? text.slice(0, lo) + "…" : "";
  }

  function hit(ev: MouseEvent): Rect | null {
    const b = canvas.getBoundingClientRect();
    const x = ev.clientX - b.left, y = ev.clientY - b.top;
    for (let i = rects.length - 1; i >= 0; i--) {
      const r = rects[i];
      if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return r;
    }
    return null;
  }

  canvas.addEventListener("mousemove", (ev) => {
    const r = hit(ev);
    if (r !== hover && (r?.node !== hover?.node)) { hover = r; schedule(); }
    if (!r) { tip.hidden = true; canvas.style.cursor = ""; return; }
    const pct = r.parent.size > 0 ? (r.node.size / r.parent.size) * 100 : 0;
    tip.replaceChildren(
      el("div", { class: "tl-tm-tip-name" }, r.node.name),
      el("div", {}, `${formatSize(r.node.size)} · ${pct < 0.1 ? "<0.1" : pct.toFixed(1)}% of ${r.parent.name || "parent"}`),
      r.node.isDir && !isRest(r.node) ? el("div", { class: "ai-dim" }, "Click to open") : "");
    tip.hidden = false;
    const b = stage.getBoundingClientRect();
    let tx = ev.clientX - b.left + 14, ty = ev.clientY - b.top + 14;
    if (tx + tip.offsetWidth > b.width - 4) tx = ev.clientX - b.left - tip.offsetWidth - 10;
    if (ty + tip.offsetHeight > b.height - 4) ty = ev.clientY - b.top - tip.offsetHeight - 10;
    tip.style.transform = `translate(${Math.max(0, tx)}px, ${Math.max(0, ty)}px)`;
    canvas.style.cursor = drillTarget(r) ? "pointer" : "default";
  });
  canvas.addEventListener("mouseleave", () => { tip.hidden = true; if (hover) { hover = null; schedule(); } });
  canvas.addEventListener("click", (ev) => {
    const r = hit(ev);
    const target = r ? drillTarget(r) : null;
    if (r && target) void drill(target, target !== r.top ? r.top : null);
    m.refocus();
  });

  /** Folder to open when a rect is clicked (deepest clickable folder). */
  function drillTarget(r: Rect): UsageNode | null {
    if (r.node.isDir && !isRest(r.node)) return r.node;
    if (r.top.isDir && !isRest(r.top)) return r.top;
    return null;
  }

  async function drill(node: UsageNode, via: UsageNode | null) {
    if (loading) return;
    if (via) stack.push(via);
    if (!kids(node).length && node.size > 0) {
      const token = ++reqToken;
      setLoading(true);
      try {
        const res = await api.diskUsage(node.path, 3, 40);
        if (m.closed || token !== reqToken) return;
        node.children = res.children ?? [];
      } catch (e) {
        if (m.closed || token !== reqToken) return;
        toast(`Couldn't read ${node.name}: ${errMsg(e)}`, "error");
        if (via) stack.pop();
        setLoading(false);
        return;
      }
      setLoading(false);
    }
    stack.push(node);
    hover = null;
    render();
  }

  function setLoading(v: boolean) {
    loading = v;
    busyMask.hidden = !v;
  }

  // ---------- chrome ----------
  function render() {
    if (m.closed) return;
    const node = current();
    crumbs.replaceChildren();
    stack.forEach((n, i) => {
      if (i > 0) crumbs.append(el("span", { class: "tl-crumb-sep" }, "›"));
      const last = i === stack.length - 1;
      const b = el("button", { class: `tl-crumb${last ? " tl-crumb-on" : ""}`, type: "button", title: n.path }, i === 0 ? rootName(n.path || root) : n.name);
      b.disabled = last;
      b.addEventListener("click", () => { stack.length = i + 1; hover = null; render(); });
      crumbs.append(b);
    });

    const list = el("div", { class: "tl-tm-list" });
    const children = kids(node);
    for (const c of children) {
      const pct = node.size > 0 ? (c.size / node.size) * 100 : 0;
      const rest = isRest(c);
      const ico = rest ? iconEl("i-file") : iconEl(iconId(extOf(c.name), c.isDir, c.name));
      const actions = el("span", { class: "tl-tm-acts" });
      if (!rest) {
        if (c.isDir) {
          const open = el("button", { class: "lm-vbtn tl-icon-btn", type: "button", title: "Open in explorer", "aria-label": `Open ${c.name} in explorer` }, "↪");
          open.addEventListener("click", (e) => { e.stopPropagation(); navigate(c.path); m.close(); });
          actions.append(open);
        }
        const rev = el("button", { class: "lm-vbtn tl-icon-btn", type: "button", title: "Show in folder", "aria-label": `Show ${c.name} in folder` }, "📂");
        rev.addEventListener("click", (e) => { e.stopPropagation(); api.reveal(c.path).catch((err) => toast(errMsg(err), "error")); });
        actions.append(rev);
      }
      const row = el("div", { class: `tl-tm-row${c.isDir && !rest ? " tl-tm-click" : ""}`, title: rest ? c.name : c.path },
        el("span", { class: "tl-tm-swatch", style: `background:${colorFor(c, stack.length)}` }),
        el("span", { class: "tl-tm-ico" }, ico),
        el("span", { class: "tl-tm-name" }, c.name),
        el("span", { class: "tl-tm-size" }, formatSize(c.size)),
        el("span", { class: "tl-tm-pct" }, `${pct < 0.1 ? "<0.1" : pct.toFixed(1)}%`),
        actions,
        el("span", { class: "tl-tm-bar" }, el("span", { style: `width:${Math.max(0.5, pct).toFixed(2)}%` })));
      if (c.isDir && !rest) {
        row.tabIndex = 0;
        row.addEventListener("click", () => void drill(c, null));
        row.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void drill(c, null); } });
      }
      list.append(row);
    }
    if (!children.length) list.append(el("div", { class: "ai-dim tl-small" }, "No items."));

    const head = el("div", { class: "tl-tm-sidehead" },
      el("div", { class: "tl-tm-total" }, el("b", {}, formatSize(node.size)), el("span", { class: "ai-dim" }, ` in ${node.name || rootName(root)}`)),
      el("div", { class: "ai-row" },
        button("↪ Open in explorer", () => { navigate(node.path); m.close(); }, "lm-btn"),
        button("📂", () => { api.reveal(node.path).catch((e) => toast(errMsg(e), "error")); }, "lm-btn", "Show in folder")));
    side.replaceChildren(head, list);
    schedule();
  }

  function renderLegend() {
    const kinds: Kind[] = ["folder", "video", "audio", "image", "code", "text", "document", "archive", "executable", "other"];
    legend.replaceChildren(...kinds.map((k) =>
      el("span", { class: "tl-tm-leg" }, el("span", { class: "tl-tm-swatch", style: `background:${KIND_COLOR[k]}` }), k === "folder" ? "folders" : k)));
  }

  // ---------- open ----------
  m.body.replaceChildren(spinner(`Measuring “${rootName(root)}”…`));
  m.foot.replaceChildren(el("span", { class: "ai-dim ai-foot-note" }, "Click a block to drill in · sizes include subfolders"), el("span", { class: "ai-spacer" }),
    button("Close", () => m.close(), "lm-btn lm-btn-primary"));

  const token = ++reqToken;
  api.diskUsage(root, 3, 40).then((tree) => {
    if (m.closed || token !== reqToken) return;
    if (!tree.name) tree.name = rootName(root);
    stack = [tree];
    renderLegend();
    m.body.classList.add("tl-tm-body");
    m.body.replaceChildren(crumbs, el("div", { class: "tl-tm-layout" }, el("div", { class: "tl-tm-left" }, stage, legend), side));
    ro = new ResizeObserver(() => schedule());
    ro.observe(stage);
    render();
  }).catch((e) => {
    if (m.closed || token !== reqToken) return;
    m.body.replaceChildren(el("div", { class: "ai-inline-err" }, `Couldn't measure this folder: ${errMsg(e)}`));
  });
}
