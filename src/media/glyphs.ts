// Inline SVG glyphs for the media player and viewer (24x24, currentColor). No image files, no icon fonts.

const NS = "http://www.w3.org/2000/svg";
const ST = `fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
const TXT = `font-family="Segoe UI Variable Display,Segoe UI,sans-serif" font-weight="800" text-anchor="middle" fill="currentColor"`;

const PLAY = `<path class="g-play" d="M8 5.6v12.8a1.1 1.1 0 0 0 1.68.93l10.1-6.4a1.1 1.1 0 0 0 0-1.86L9.68 4.67A1.1 1.1 0 0 0 8 5.6z" fill="currentColor"/>`;
const PAUSE = `<path class="g-pause" d="M7.2 4.5h2.6c.66 0 1.2.54 1.2 1.2v12.6c0 .66-.54 1.2-1.2 1.2H7.2c-.66 0-1.2-.54-1.2-1.2V5.7c0-.66.54-1.2 1.2-1.2zm7 0h2.6c.66 0 1.2.54 1.2 1.2v12.6c0 .66-.54 1.2-1.2 1.2h-2.6c-.66 0-1.2-.54-1.2-1.2V5.7c0-.66.54-1.2 1.2-1.2z" fill="currentColor"/>`;
const ARC = `<path d="M12 4.2a8 8 0 1 1-7.6 5.5" ${ST} stroke-width="1.9"/><path d="M12.6 1.4v5.6L8.6 4.2z" fill="currentColor"/>`;

export const GLYPHS = {
  /** Play and pause in one svg; CSS crossfades `.g-play` / `.g-pause`. */
  playPause: PLAY + PAUSE,
  play: PLAY,
  back10: `${ARC}<text x="12" y="15.6" font-size="7.4" ${TXT}>10</text>`,
  fwd10: `<g transform="matrix(-1 0 0 1 24 0)">${ARC}</g><text x="12" y="15.6" font-size="7.4" ${TXT}>10</text>`,
  /** Speaker with low/high waves and a mute cross; CSS picks by `data-vol` on the button. */
  volume: `<path d="M4.5 9.2h3L11.6 5.8a.6.6 0 0 1 1 .46v11.48a.6.6 0 0 1-1 .46L7.5 14.8h-3a1 1 0 0 1-1-1V10.2a1 1 0 0 1 1-1z" fill="currentColor"/>`
    + `<path class="g-vlo" d="M15.6 9.4a3.6 3.6 0 0 1 0 5.2" ${ST}/>`
    + `<path class="g-vhi" d="M18.2 6.8a7.3 7.3 0 0 1 0 10.4" ${ST}/>`
    + `<path class="g-vx" d="M16 9.5l5 5M21 9.5l-5 5" ${ST}/>`,
  cc: `<rect x="2.8" y="5.2" width="18.4" height="13.6" rx="3" ${ST} stroke-width="1.8"/><text x="12" y="15.2" font-size="7.2" ${TXT}>CC</text>`,
  pip: `<rect x="2.8" y="4.8" width="18.4" height="14.4" rx="2.6" ${ST} stroke-width="1.8"/><rect x="12" y="11.4" width="7" height="5.4" rx="1.2" fill="currentColor"/>`,
  /** Enter and exit fullscreen; CSS picks by `.lm-fs` on the host. */
  fullscreen: `<path class="g-fs-in" d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15" ${ST}/>`
    + `<path class="g-fs-out" d="M9 4v3.5A1.5 1.5 0 0 1 7.5 9H4M20 9h-3.5A1.5 1.5 0 0 1 15 7.5V4M15 20v-3.5a1.5 1.5 0 0 1 1.5-1.5H20M4 15h3.5A1.5 1.5 0 0 1 9 16.5V20" ${ST}/>`,
  prev: `<rect x="5" y="5" width="2.4" height="14" rx="1" fill="currentColor"/><path d="M19 6.1v11.8a1 1 0 0 1-1.55.83L9.3 13.25a1.5 1.5 0 0 1 0-2.5l8.15-5.48A1 1 0 0 1 19 6.1z" fill="currentColor"/>`,
  next: `<rect x="16.6" y="5" width="2.4" height="14" rx="1" fill="currentColor"/><path d="M5 6.1v11.8a1 1 0 0 0 1.55.83l8.15-5.48a1.5 1.5 0 0 0 0-2.5L6.55 5.27A1 1 0 0 0 5 6.1z" fill="currentColor"/>`,
  shuffle: `<path d="M3.5 7h2.8c4.4 0 6.4 10 10.8 10h3.4M3.5 17h2.8c1.6 0 2.9-1.3 4-3M13 10c1.1-1.7 2.4-3 4.1-3h3.4M18 4.5L20.5 7 18 9.5M18 14.5l2.5 2.5-2.5 2.5" ${ST} stroke-width="1.8"/>`,
  /** Repeat; `.g-one` shows the "1" badge when repeating one track. */
  repeat: `<path d="M4.5 11.5V10a3 3 0 0 1 3-3h12M17 4.5L19.5 7 17 9.5M19.5 12.5V14a3 3 0 0 1-3 3h-12M7 19.5L4.5 17 7 14.5" ${ST} stroke-width="1.8"/><text class="g-one" x="12" y="14.4" font-size="6.6" ${TXT}>1</text>`,
  note: `<path d="M9 17.6V6.4l10-2.2v11" ${ST} stroke-width="1.8"/><circle cx="6.6" cy="17.6" r="2.6" fill="currentColor"/><circle cx="16.6" cy="15.2" r="2.6" fill="currentColor"/>`,
  close: `<path d="M6 6l12 12M18 6L6 18" ${ST}/>`,
  external: `<path d="M14 4h6v6M20 4l-8.5 8.5M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5" ${ST} stroke-width="1.8"/>`,
  folder: `<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" ${ST} stroke-width="1.8"/>`,
  chevLeft: `<path d="M14.5 5.5L8 12l6.5 6.5" ${ST} stroke-width="2.2"/>`,
  chevRight: `<path d="M9.5 5.5L16 12l-6.5 6.5" ${ST} stroke-width="2.2"/>`,
} as const;

export type GlyphName = keyof typeof GLYPHS;

/** New `<svg class="lm-g">` for a glyph. */
export function glyph(name: GlyphName, cls = ""): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", cls ? `lm-g ${cls}` : "lm-g");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.innerHTML = GLYPHS[name];
  return svg;
}
