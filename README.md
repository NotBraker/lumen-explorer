<div align="center">

<img src="app-icon.png" width="96" alt="Lumen Explorer icon" />

# Lumen Explorer

**A fast, lightweight file explorer for Windows that plays your media, sorts with AI, and stays out of your RAM.**

Built with [Tauri 2](https://tauri.app) (Rust) and plain TypeScript: no Electron, no UI framework.

![Lumen Explorer grid view](docs/grid.png)

</div>

---

## Why

Windows File Explorer can't play a video, can't tell you which files are duplicates, and has no idea what to do with a folder of 500 random downloads. Lumen Explorer does all of that, ships as a ~4 MB executable, and uses the system WebView2 runtime instead of bundling Chromium.

## Features

### Browsing
- **Chrome-style tabs**, back/forward/up, and an editable breadcrumb address bar
- **Virtualized list and grid** that stay smooth with 100,000+ files
- **Real Windows thumbnails** for videos, photos, PDFs and Office files, cached on disk
- **Live refresh**: the folder updates when files change on disk
- **Command palette** (`Ctrl+K`) for every action, recent folders, places and paths
- **Drag and drop with other apps**: drag files out to Discord, a browser or the desktop, or drop files in from Windows Explorer
- Recent folders, pinned favorites, a Properties dialog, folder sizes, "Open terminal here" and "Open in VS Code"
- About 80 custom file-type icons, including Roblox (`.rbxl`, `.rbxm`, `.luau`) and Minecraft (`.mcworld`, `.schem`, `.mcpack`…)

### Smarter sorting and search
- Natural sort order (`file2` before `file10`) with folders first
- Group by kind, date or size
- Instant filter tokens: `*.mp4`, `kind:video`, `ext:java,kt`, `size>10mb`, `-draft`
- The same tokens work for recursive subfolder search (`Shift+Enter`)

### Media built in
![Video player with subtitles](docs/player.png)

- Video, audio, images, PDFs and text/code open inside the app (press **Space** for a quick look)
- Media streams from disk instead of loading into memory
- `.srt`/`.vtt` subtitles next to a video load automatically
- Videos and audio resume where you left off
- Audio has shuffle and repeat, and you can change playback speed
- Formats WebView2 can't decode (mkv, avi, HEVC) get an **Open in default player** button

### AI Sort, with any AI
![AI Sort review](docs/ai-sort.png)

1. Select some files and press **AI Sort** (`Ctrl+Shift+A`).
2. Copy the generated prompt. It contains your folder tree and the selected file names, never file contents or full paths.
3. Paste it into ChatGPT, Claude, Gemini or any other AI chatbot, then paste its JSON reply back.
4. Review every move and rename, untick what you don't want, and apply.
5. Changed your mind? **Undo last AI sort** puts everything back.

The AI is asked to copy *your* naming style, can create new folders, and can suggest clearer names for meaningless files like `IMG_2931` or `download (3)`. The Rust backend checks the reply before anything moves:
- it only touches the files you selected
- it can't escape the current folder (no `..`, drive letters or junction tricks)
- it never deletes anything
- it handles name clashes with `name (2).ext`

**Ask AI** (`Ctrl+Shift+Q`) builds a prompt for any question about the selected files, for example "what can I delete?" or "explain these code files".

### Tools
- **Batch rename**: find & replace (regex), case changes, prefix/suffix and numbering, with a live preview and undo
- **Duplicate finder**: matches files by content hash, auto-selects which copies to keep, and sends the rest to the Recycle Bin
- **Disk usage**: a treemap of what's taking up space
- **Zip viewer**: browse `.zip` contents without extracting

## Install

Download the latest installer from the [Releases](../../releases) page. Windows 10/11 (x64) only; WebView2 is already included in Windows 11.

## Build from source

Requirements:
- [Node.js](https://nodejs.org) 20+
- [Rust](https://rustup.rs) (stable, MSVC toolchain)
- Visual Studio Build Tools with the "Desktop development with C++" workload

```bash
git clone https://github.com/<your-username>/lumen-explorer.git
cd lumen-explorer
npm install
npm run tauri dev          # run with hot reload
npm run tauri build        # release build + NSIS installer in src-tauri/target/release/bundle
```

Tests:

```bash
npm run typecheck
cd src-tauri && cargo test
```

## Keyboard shortcuts

| Action | Keys |
|---|---|
| Command palette | `Ctrl+K` |
| Quick look | `Space` |
| New tab / close tab | `Ctrl+T` / `Ctrl+W` |
| Back / forward / up | `Alt+←` / `Alt+→` / `Alt+↑` |
| Address bar / filter | `Ctrl+L` / `Ctrl+F` |
| Details / grid view | `Ctrl+1` / `Ctrl+2` |
| Thumbnail size | `Ctrl+wheel`, `Ctrl+=` / `Ctrl+-` |
| Preview pane | `Ctrl+P` |
| AI Sort / Ask AI | `Ctrl+Shift+A` / `Ctrl+Shift+Q` |
| Rename / batch rename | `F2` (2+ selected = batch) |
| Properties | `Alt+Enter` |
| New folder | `Ctrl+Shift+N` |
| Terminal here / VS Code | ``Ctrl+` `` / `Ctrl+Shift+E` |
| Delete (to Recycle Bin) | `Delete` |

## How it stays light

- **No bundled browser.** The UI runs in the system WebView2, and the binary is about 4 MB.
- **No framework.** Plain DOM with recycled, virtualized rows; one SVG sprite for all icons.
- **Media streams** over Tauri's asset protocol with HTTP range requests and is never copied into JS memory.
- **Thumbnails** come from the Windows shell on two background threads and are cached as PNGs on disk, with no in-memory cache.
- **Players release** their decoders as soon as you move on.

## Project layout

```
src/                 TypeScript frontend (no framework)
  shell/             tabs, virtual list, sorting, palette, keyboard, drag & drop
  media/             preview pane, full-screen viewer, player
  ai/                AI Sort and Ask AI prompt builders + modal
  tools/             batch rename, duplicates, disk usage, zip viewer
  ui/                shared helpers and the SVG icon sprite
  api.ts             the typed IPC contract with the backend
src-tauri/src/       Rust backend
  fs_ops.rs          listing, search, copy/move, Recycle Bin, text preview
  plan.rs            AI plan parsing, validation, apply + undo journal
  thumbs.rs          Windows shell thumbnails + disk cache (thumb:// protocol)
  tools.rs           folder sizes, duplicates, disk usage, batch rename, zip
  watch.rs           folder watcher for live refresh
```

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
