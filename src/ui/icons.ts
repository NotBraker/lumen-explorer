// File-type icons as one inline SVG sprite. Every row references a <symbol> via
// <use>, so 100k rows cost no extra parsing or image decoding.

import { api, type Entry } from "../api";

const NS = "http://www.w3.org/2000/svg";

// ---- shapes (32x32 viewBox) -------------------------------------------------

const PAGE = "M8 2h11.5L26 8.5V28a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z";
const FOLD = "M19.5 2v4.5a2 2 0 0 0 2 2H26z";

const page = (color: string, inner = "") =>
  `<path d="${PAGE}" fill="${color}"/><path d="${FOLD}" fill="#fff" fill-opacity=".38"/>${inner}`;

function label(text: string, fg = "#fff"): string {
  const size = text.length >= 5 ? 5.6 : text.length === 4 ? 6.4 : text.length === 3 ? 7.6 : text.length === 2 ? 9.5 : 12;
  return `<text x="16" y="${text.length <= 2 ? 23.5 : 22.5}" text-anchor="middle" font-family="Segoe UI Variable Display,Segoe UI,sans-serif" font-weight="800" font-size="${size}" fill="${fg}" letter-spacing="-.2">${text}</text>`;
}

const W = `fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"`;

const GLYPH = {
  play: `<path d="M13 13.2v9.6l7.8-4.8z" fill="#fff"/>`,
  note: `<path d="M20 11.5v8.3a2.4 2.4 0 1 1-1.6-2.3V14l-5 1.2v6.6a2.4 2.4 0 1 1-1.6-2.3v-6.6z" fill="#fff"/>`,
  image: `<circle cx="12.5" cy="14.2" r="2.1" fill="#fff"/><path d="M8.8 25.5l5-6.3 3.1 3.6 3-3.9 4.3 6.6z" fill="#fff"/>`,
  lines: `<path d="M10.5 14h11M10.5 18h11M10.5 22h7" ${W}/>`,
  code: `<path d="M13 14.5l-3.5 3.5 3.5 3.5M19 14.5l3.5 3.5-3.5 3.5" ${W}/>`,
  zip: `<path d="M14 3h2v2h-2zM16 5h2v2h-2zM14 7h2v2h-2zM16 9h2v2h-2zM14 11h2v2h-2z" fill="#fff" fill-opacity=".85"/><rect x="13" y="15" width="6" height="7.5" rx="1.4" fill="#fff"/><rect x="15" y="18.5" width="2" height="2.4" rx=".6" fill="#7c5212"/>`,
  window: `<rect x="9.5" y="13" width="13" height="11" rx="1.6" ${W}/><path d="M9.5 16.5h13" ${W}/>`,
  cube: `<path d="M16 11.2l6.2 3.4v7L16 25l-6.2-3.4v-7z" ${W} stroke-width="1.6"/><path d="M9.8 14.6l6.2 3.4 6.2-3.4M16 18v7" ${W} stroke-width="1.6"/>`,
  link: `<path d="M12 22l8-8M14 14h6v6" ${W}/>`,
  disc: `<circle cx="16" cy="18.5" r="6.5" ${W}/><circle cx="16" cy="18.5" r="1.6" fill="#fff"/>`,
  book: `<path d="M10 13.5c2.5-.8 4.5-.5 6 .8 1.5-1.3 3.5-1.6 6-.8V24c-2.5-.8-4.5-.5-6 .8-1.5-1.3-3.5-1.6-6-.8z" ${W} stroke-width="1.5"/><path d="M16 14.3v10.5" ${W} stroke-width="1.5"/>`,
};

const FOLDER_BACK = `<path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h6.3a2 2 0 0 1 1.4.6L16 9.3h10.5A2.5 2.5 0 0 1 29 11.8V13H3z" fill="#d9952a"/>`;
const FOLDER_FRONT = `<path d="M3 12.5h26v12A2.5 2.5 0 0 1 26.5 27h-21A2.5 2.5 0 0 1 3 24.5z" fill="#f6bd45"/><path d="M3 12.5h26v1.3H3z" fill="#fff" fill-opacity=".25"/>`;

const ROBLOX = `<g transform="rotate(15 16 16)"><rect x="5.5" y="5.5" width="21" height="21" rx="2.2" fill="#f4f5f7" stroke="#3b4150" stroke-width="1.2"/><rect x="13" y="13" width="6" height="6" rx=".6" fill="#22262e"/></g>`;

// Isometric grass block: green top, dirt sides with a grass lip and a few speckles.
const GRASS_BLOCK = [
  `<path d="M16 3.5L28.5 10 16 16.5 3.5 10z" fill="#71c13d"/>`,
  `<path d="M10 7.6l2 1-2 1-2-1zM20 6.2l2 1-2 1-2-1zM17 11.2l2 1-2 1-2-1z" fill="#8fd65a"/>`,
  `<path d="M3.5 10L16 16.5V29L3.5 22.5z" fill="#8b5a33"/>`,
  `<path d="M28.5 10L16 16.5V29l12.5-6.5z" fill="#6c4425"/>`,
  `<path d="M3.5 10L16 16.5v3.2l-2-1v1.6l-2.4-1.2v-1.4l-2.6-1.4v1.8l-2.2-1.1v-2L3.5 13.2z" fill="#5ea832"/>`,
  `<path d="M28.5 10L16 16.5v3.2l2.2-1.1v1.4l2.6-1.4v-1.6l2.4-1.2v1.8l2.2-1.1V12z" fill="#4c8a27"/>`,
  `<path d="M6.5 18.5l1.6.8v1.6l-1.6-.8zM10.5 23l1.6.8v1.6l-1.6-.8zM12.8 19.4l1.4.7v1.4l-1.4-.7z" fill="#a0703f"/>`,
  `<path d="M24.5 17.4l-1.6.8v1.6l1.6-.8zM20.5 23.4l-1.6.8v1.6l1.6-.8z" fill="#553219"/>`,
].join("");

/** Folder with a small emblem in its lower-right corner. */
const badgedFolder = (emblem: string) =>
  `${FOLDER_BACK}${FOLDER_FRONT}<g transform="translate(15.5 13.5) scale(.47)">${emblem}</g>`;

// ---- places (sidebar / tabs) ------------------------------------------------

const S = (c: string) => `fill="none" stroke="${c}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"`;
const PLACES: Record<string, string> = {
  "p-home": `<path d="M5 15L16 6l11 9" ${S("#5b9bff")}/><path d="M8.5 13v13h5.5v-7h4v7h5.5V13" ${S("#5b9bff")}/>`,
  "p-desktop": `<rect x="4" y="6" width="24" height="16" rx="2.5" ${S("#38bdf8")}/><path d="M12 27h8M16 22v5" ${S("#38bdf8")}/>`,
  "p-documents": page("#4f7fd9", GLYPH.lines),
  "p-downloads": `<path d="M16 5v14M10 13.5l6 6 6-6" ${S("#34d399")}/><path d="M6 21v3.5A2.5 2.5 0 0 0 8.5 27h15a2.5 2.5 0 0 0 2.5-2.5V21" ${S("#34d399")}/>`,
  "p-pictures": `<rect x="4" y="6" width="24" height="20" rx="3" ${S("#2dd4bf")}/><circle cx="11.5" cy="12.5" r="2.2" fill="#2dd4bf"/><path d="M5 23l7-7 5 5 3.5-3.5L27 24" ${S("#2dd4bf")}/>`,
  "p-music": `<path d="M12 23V8l14-3v15" ${S("#f472b6")}/><circle cx="8.8" cy="23.2" r="3.4" fill="#f472b6"/><circle cx="22.8" cy="20.2" r="3.4" fill="#f472b6"/>`,
  "p-videos": `<rect x="4" y="7" width="24" height="18" rx="3" ${S("#a78bfa")}/><path d="M13.5 11.8v8.4l7-4.2z" fill="#a78bfa"/>`,
  "p-drive": `<rect x="3.5" y="9" width="25" height="14" rx="3" ${S("#94a3b8")}/><path d="M8 18.5h7" ${S("#94a3b8")}/><circle cx="23" cy="16" r="1.6" fill="#34d399"/>`,
  "p-search": `<circle cx="14" cy="14" r="8" ${S("#94a3b8")}/><path d="M20 20l7 7" ${S("#94a3b8")}/>`,
  "p-recycle": `<path d="M7 9h18M12 9V6h8v3M9 9l1.5 18h11L23 9" ${S("#94a3b8")}/>`,
  "p-network": `<rect x="5" y="5" width="22" height="15" rx="2" ${S("#38bdf8")}/><path d="M16 20v6M9 27h14" ${S("#38bdf8")}/>`,
  "p-star": `<path d="M16 4.5l3.4 7 7.6 1.1-5.5 5.4 1.3 7.6L16 22l-6.8 3.6 1.3-7.6L5 12.6l7.6-1.1z" fill="#fbbf24"/>`,
};

// ---- extension table --------------------------------------------------------

type Def = { id: string; svg: string };
const BY_EXT = new Map<string, string>();
const SYMBOLS: Def[] = [];

function def(id: string, svg: string, exts = ""): void {
  SYMBOLS.push({ id, svg });
  for (const e of exts.split(" ")) if (e) BY_EXT.set(e, id);
}
/** Language/format page with a short text badge. */
function lang(exts: string, text: string, color: string, fg = "#fff"): void {
  def(`i-${exts.split(" ")[0]}`, page(color, label(text, fg)), exts);
}

def("i-folder", FOLDER_BACK + FOLDER_FRONT);
def("i-folder-roblox", badgedFolder(ROBLOX));
def("i-folder-minecraft", badgedFolder(GRASS_BLOCK));
def("i-file", page("#6b7385"));

def("i-video", page("#8b5cf6", GLYPH.play), "mp4 m4v webm mov mkv avi wmv flv mpg mpeg 3gp ts mts m2ts ogv");
def("i-audio", page("#ec4899", GLYPH.note), "mp3 wav flac aac m4a ogg oga opus wma aiff aif mid midi");
def("i-image", page("#14b8a6", GLYPH.image), "png jpg jpeg gif webp bmp ico avif tif tiff heic raw cr2 nef");
lang("svg", "SVG", "#ffb13b", "#3b2600");
lang("psd", "PS", "#1c3b6e", "#31a8ff");

lang("pdf", "PDF", "#e5484d");
lang("doc docx odt pages", "W", "#2b6cd8");
lang("xls xlsx ods numbers csv tsv", "X", "#1f9d55");
lang("ppt pptx odp key", "P", "#e8622c");
def("i-book", page("#7c5cd6", GLYPH.book), "epub mobi azw3");

def("i-text", page("#7a8394", GLYPH.lines), "txt log nfo rtf");
lang("md markdown", "MD", "#4b5d7a");
lang("srt vtt sub ass", "CC", "#d39b16", "#2b1d00");

def("i-zip", page("#b7791f", GLYPH.zip), "zip rar 7z tar gz tgz bz2 xz zst cab");
def("i-disc", page("#64748b", GLYPH.disc), "iso dmg img");
lang("apk", "APK", "#3ddc84", "#0b3b1f");
def("i-exe", page("#475569", GLYPH.window), "exe msi appx msix com");
lang("dll sys bin dat", "BIN", "#52525b");
def("i-link", page("#0ea5e9", GLYPH.link), "lnk url");
lang("bat cmd ps1 sh bash zsh", ">_", "#15803d");

lang("ttf otf woff woff2", "Aa", "#64748b");
def("i-3d", page("#0ea5e9", GLYPH.cube), "obj fbx gltf glb stl 3ds dae");
lang("blend", "BLND", "#ea7600");

// Code
lang("java", "JAVA", "#e76f00");
lang("class", "CLS", "#b45309");
lang("jar war", "JAR", "#9a3412");
lang("py pyw", "PY", "#3776ab");
lang("ipynb", "NB", "#f37626");
lang("js mjs cjs", "JS", "#f7df1e", "#2a2600");
lang("ts mts cts", "TS", "#3178c6");
lang("jsx tsx", "JSX", "#149eca");
lang("html htm", "HTML", "#e34f26");
lang("css", "CSS", "#663399");
lang("scss sass less", "SCSS", "#cd6799");
lang("json jsonc", "{ }", "#cb8a12");
lang("yaml yml", "YML", "#cb171e");
lang("toml", "TOML", "#9c4221");
lang("xml plist", "XML", "#0060ac");
lang("ini cfg conf env properties", "CFG", "#6b7280");
lang("c", "C", "#555da8");
lang("h hpp hh", "H", "#6b72c3");
lang("cpp cc cxx", "C++", "#00599c");
lang("cs", "C#", "#68217a");
lang("go", "GO", "#00add8");
lang("rs", "RS", "#b7410e");
lang("rb", "RB", "#cc342d");
lang("php", "PHP", "#777bb4");
lang("swift", "SWFT", "#f05138");
lang("kt kts", "KT", "#7f52ff");
lang("dart", "DART", "#0175c2");
lang("lua", "LUA", "#2c2d72");
lang("luau", "LUAU", "#00a2ff");
lang("r", "R", "#276dc3");
lang("scala", "SC", "#dc322f");
lang("zig", "ZIG", "#f7a41d", "#2b1a00");
lang("asm s", "ASM", "#6e4c13");
lang("sql db sqlite", "SQL", "#e38c00");
lang("vue", "VUE", "#41b883");
lang("svelte", "SV", "#ff3e00");
lang("gradle", "GRDL", "#02303a");
def("i-code", page("#6366f1", GLYPH.code));

// Games
def("i-roblox", ROBLOX, "rbxl rbxlx rbxm rbxmx");
def("i-minecraft", GRASS_BLOCK,
  "mcworld mcpack mcaddon mctemplate mcstructure mcfunction mcmeta mca mcr nbt schem schematic litematic");

for (const [id, svg] of Object.entries(PLACES)) SYMBOLS.push({ id, svg });

// ---- lookup -----------------------------------------------------------------

const ROBLOX_DIR = /roblox|rbx/i;
const MINECRAFT_DIR = /minecraft|^\.?mc[-_ ]|^(resourcepacks|shaderpacks|saves|datapacks|behavior_packs|resource_packs)$/i;
const CODE_EXT = new Set(["mjs", "cjs", "kts", "cmake", "mk", "makefile", "pl", "pm", "hs", "ex", "exs", "erl", "clj", "fs", "vb", "groovy", "nim", "jl", "m", "mm", "proto", "graphql", "gql"]);

/** Symbol id for an entry. Folders named after Roblox/Minecraft get themed folders. */
export function iconId(ext: string, isDir: boolean, name = ""): string {
  if (isDir) {
    if (ROBLOX_DIR.test(name)) return "i-folder-roblox";
    if (MINECRAFT_DIR.test(name)) return "i-folder-minecraft";
    return "i-folder";
  }
  return BY_EXT.get(ext) ?? (CODE_EXT.has(ext) ? "i-code" : "i-file");
}

// ---- Windows icons ----------------------------------------------------------


/** "windows" = the icons Explorer shows, straight from the shell; "lumen" = the built-in set. */
let iconSet: "windows" | "lumen" = "windows";
export const setIconSet = (s: "windows" | "lumen") => (iconSet = s);
export const nativeIcons = () => iconSet === "windows" && !(import.meta.env.DEV && !("isTauri" in window));

/** Types whose icon differs per file. */
const OWN_ICON = new Set(["exe", "lnk", "ico", "url", "cur", "ani", "msc", "scr", "appref-ms", "library-ms", "cpl", "theme"]);

/** Shell icon name for an entry: per-file only where Windows does that too. */
export function shellIconName(e: Pick<Entry, "ext" | "isDir" | "path" | "attrs">): string {
  if (e.isDir) return (e.attrs & 5) !== 0 || /^([a-z]:\\?$|\\\\)/i.test(e.path) ? e.path : "dir:";
  return OWN_ICON.has(e.ext) ? e.path : "ext:" + e.ext;
}

/** `<img>` with a shell icon, falling back to a sprite symbol when Windows has none. */
export function shellIcon(name: string, px: number, fallback = "i-file"): HTMLElement | SVGSVGElement {
  if (!nativeIcons()) return iconEl(fallback);
  const img = document.createElement("img");
  img.className = "sico";
  img.alt = "";
  img.draggable = false;
  img.width = img.height = px;
  img.src = api.iconUrl(name, Math.round(px * (window.devicePixelRatio || 1)));
  let retried = false;
  img.addEventListener("error", () => {
    if (retried) {
      img.replaceWith(iconEl(fallback));
      return;
    }
    // a busy worker queue is transient: one more try before the built-in icon
    retried = true;
    const src = img.src;
    setTimeout(() => (img.src = src + "&r=1"), 1200);
  });
  return img;
}

/** Points a recycled container at the right icon for `e`, touching the DOM only on change. */
export function setEntryIcon(host: HTMLElement, e: Entry, px: number): void {
  const fb = iconId(e.ext, e.isDir, e.name);
  const name = nativeIcons() ? shellIconName(e) : fb;
  const key = name + "|" + px;
  if (host.dataset.ico !== key) {
    host.dataset.ico = key;
    host.replaceChildren(nativeIcons() ? shellIcon(name, px, fb) : iconEl(fb));
  }
  host.classList.toggle("is-link", e.ext === "lnk" || e.ext === "url");
}

let installed = false;
/** Injects the sprite once. Call before rendering any icon. */
export function installIcons(): void {
  if (installed) return;
  installed = true;
  const holder = document.createElement("div");
  holder.style.cssText = "position:absolute;width:0;height:0;overflow:hidden";
  holder.setAttribute("aria-hidden", "true");
  holder.innerHTML = `<svg xmlns="${NS}">${SYMBOLS.map((s) => `<symbol id="${s.id}" viewBox="0 0 32 32">${s.svg}</symbol>`).join("")}</svg>`;
  document.body.prepend(holder);
}

/** New `<svg class="ico">` referencing a symbol. */
export function iconEl(id: string, cls = ""): SVGSVGElement {
  installIcons();
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", cls ? `ico ${cls}` : "ico");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(NS, "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

/** Points a recycled container's icon at `id`, touching the DOM only when it changes. */
export function setIcon(host: HTMLElement, id: string): void {
  if (host.dataset.ico === id) return;
  host.dataset.ico = id;
  host.textContent = "";
  host.append(iconEl(id));
}

/** Icon for an entry, convenience for one-off renders. */
export function entryIcon(e: Entry, px = 16): HTMLElement | SVGSVGElement {
  return nativeIcons() ? shellIcon(shellIconName(e), px, iconId(e.ext, e.isDir, e.name)) : iconEl(iconId(e.ext, e.isDir, e.name));
}
