// View modes, icon sizes and details columns.

import type { SortKey } from "./sort";

export type ViewMode = "icons" | "small" | "list" | "details" | "tiles" | "content";

/** Icon sizes: Explorer's medium / large / extra large plus in-between zoom steps. */
export const ICON_STEPS = [48, 64, 96, 128, 160, 208, 256];
/** Details row heights for compact / normal / comfy. */
export const ROW_HEIGHTS = [22, 28, 34];
export const DENSITY_LABEL = ["Compact", "Normal", "Comfortable"];

/** Ctrl+wheel order, smallest to biggest. */
export const ZOOM: [ViewMode, number][] = [
  ["content", 0], ["tiles", 0], ["details", 0], ["list", 0], ["small", 0],
  ...ICON_STEPS.map((p): [ViewMode, number] => ["icons", p]),
];

export interface ViewDef {
  label: string;
  icon: string;
  mode: ViewMode;
  px: number;
  key: string;
}
export const VIEWS: ViewDef[] = [
  { label: "Extra large icons", icon: "\uE91B", mode: "icons", px: 256, key: "Ctrl+Shift+1" },
  { label: "Large icons", icon: "\uE739", mode: "icons", px: 96, key: "Ctrl+Shift+2" },
  { label: "Medium icons", icon: "\uE80A", mode: "icons", px: 48, key: "Ctrl+Shift+3" },
  { label: "Small icons", icon: "\uE80A", mode: "small", px: 0, key: "Ctrl+Shift+4" },
  { label: "List", icon: "\uE8FD", mode: "list", px: 0, key: "Ctrl+Shift+5" },
  { label: "Details", icon: "\uE8BC", mode: "details", px: 0, key: "Ctrl+Shift+6" },
  { label: "Tiles", icon: "\uE8A9", mode: "tiles", px: 0, key: "Ctrl+Shift+7" },
  { label: "Content", icon: "\uE8C4", mode: "content", px: 0, key: "Ctrl+Shift+8" },
];

export type ColId =
  | "name" | "modified" | "type" | "size" | "created" | "accessed" | "ext" | "kind" | "folder" | "original" | "deleted" | "attributes"
  | "dimensions" | "length" | "title" | "artist" | "album" | "authors" | "tags" | "taken" | "rating" | "bitrate" | "company" | "version";

export interface ColDef {
  label: string;
  width: number;
  sort?: SortKey;
  /** Grouping whose buckets the header's filter menu offers. */
  filter?: "name" | "date" | "type" | "size" | "created" | "kind";
  right?: boolean;
  /** Windows property, loaded lazily for the rows on screen. */
  prop?: string;
}

export const COLS: Record<ColId, ColDef> = {
  name: { label: "Name", width: 256, sort: "name", filter: "name" },
  modified: { label: "Date modified", width: 144, sort: "modified", filter: "date" },
  type: { label: "Type", width: 120, sort: "type", filter: "type" },
  size: { label: "Size", width: 80, sort: "size", filter: "size", right: true },
  created: { label: "Date created", width: 144, sort: "created", filter: "created" },
  accessed: { label: "Date accessed", width: 144, sort: "accessed" },
  ext: { label: "File extension", width: 100, sort: "ext" },
  kind: { label: "Kind", width: 100, sort: "kind", filter: "kind" },
  attributes: { label: "Attributes", width: 80 },
  folder: { label: "Folder path", width: 260 },
  original: { label: "Original Location", width: 260, sort: "original" },
  deleted: { label: "Date Deleted", width: 144, sort: "deleted" },
  dimensions: { label: "Dimensions", width: 110, prop: "System.Image.Dimensions" },
  length: { label: "Length", width: 80, prop: "System.Media.Duration", right: true },
  title: { label: "Title", width: 160, prop: "System.Title" },
  artist: { label: "Contributing artists", width: 150, prop: "System.Music.Artist" },
  album: { label: "Album", width: 150, prop: "System.Music.AlbumTitle" },
  authors: { label: "Authors", width: 130, prop: "System.Author" },
  tags: { label: "Tags", width: 130, prop: "System.Keywords" },
  taken: { label: "Date taken", width: 144, prop: "System.Photo.DateTaken" },
  rating: { label: "Rating", width: 90, prop: "System.Rating" },
  bitrate: { label: "Bit rate", width: 90, prop: "System.Audio.EncodingBitrate" },
  company: { label: "Company", width: 130, prop: "System.Company" },
  version: { label: "File version", width: 110, prop: "System.FileVersion" },
};

/** Columns users can pick (the rest belong to special views). */
export const PICKABLE: ColId[] = (Object.keys(COLS) as ColId[]).filter((c) => !["name", "folder", "original", "deleted"].includes(c));
