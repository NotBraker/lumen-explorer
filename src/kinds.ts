// File-kind classification shared by the list, preview, viewer and AI sorter.

export type Kind =
  | "folder" | "video" | "audio" | "image" | "code" | "text" | "document"
  | "archive" | "executable" | "font" | "model3d" | "game" | "other";

const MAP: Record<string, Kind> = {};
const add = (kind: Kind, exts: string) => exts.split(" ").forEach((e) => (MAP[e] = kind));

add("video", "mp4 m4v webm mov mkv avi wmv flv mpg mpeg 3gp ts mts m2ts ogv");
add("audio", "mp3 wav flac aac m4a ogg oga opus wma aiff aif mid midi");
add("image", "png jpg jpeg gif webp bmp svg ico avif tif tiff heic psd raw cr2 nef");
add("code", "java kt kts js mjs cjs ts tsx jsx py rb go rs c h cpp hpp cc cs swift php lua luau sh bat ps1 cmd sql html htm css scss sass less vue svelte json yaml yml toml xml gradle ini cfg dart r scala zig asm ipynb");
add("text", "txt md markdown log csv tsv rtf nfo srt vtt sub");
add("document", "pdf doc docx xls xlsx ppt pptx odt ods odp epub pages key numbers");
add("archive", "zip rar 7z tar gz tgz bz2 xz zst iso dmg cab jar war apk");
add("executable", "exe msi dll appx msix bin com lnk url");
add("font", "ttf otf woff woff2");
add("model3d", "obj fbx gltf glb stl blend 3ds dae");
add("game", "rbxl rbxlx rbxm rbxmx mcworld mcpack mcaddon mctemplate mcstructure mcfunction mcmeta mca mcr nbt schem schematic litematic");

/** All known extensions of a kind (empty for "folder" and "other"). */
export function extsOf(kind: Kind): string[] {
  return Object.keys(MAP).filter((e) => MAP[e] === kind);
}

export function kindOf(ext: string, isDir = false): Kind {
  if (isDir) return "folder";
  return MAP[ext] ?? "other";
}

/** Formats the WebView (WebView2/Chromium) can play inline. Others open externally. */
const PLAYABLE_VIDEO = new Set(["mp4", "m4v", "webm", "mov", "ogv"]);
const PLAYABLE_AUDIO = new Set(["mp3", "wav", "flac", "aac", "m4a", "ogg", "oga", "opus"]);
const VIEWABLE_IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif"]);

export const canPlayVideo = (ext: string) => PLAYABLE_VIDEO.has(ext);
export const canPlayAudio = (ext: string) => PLAYABLE_AUDIO.has(ext);
export const canViewImage = (ext: string) => VIEWABLE_IMAGE.has(ext);
export const canViewText = (ext: string) => {
  const k = kindOf(ext);
  return k === "code" || k === "text";
};

export const KIND_LABEL: Record<Kind, string> = {
  folder: "Folders", video: "Videos", audio: "Audio", image: "Images", code: "Code",
  text: "Text", document: "Documents", archive: "Archives", executable: "Programs",
  font: "Fonts", model3d: "3D Models", game: "Game files", other: "Other",
};

/** Small inline glyphs; one string per kind to avoid any icon asset loading. */
export const KIND_ICON: Record<Kind, string> = {
  folder: "📁", video: "🎬", audio: "🎵", image: "🖼️", code: "📜", text: "📄",
  document: "📕", archive: "🗜️", executable: "⚙️", font: "🔤", model3d: "🧊", game: "🎮", other: "📦",
};
