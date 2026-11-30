<div align="center">

<img src="app-icon.png" width="96" alt="Lumen Explorer icon" />

# Lumen Explorer

**Looks and works like Windows 11 File Explorer, and also plays your media, sorts with AI, and stays out of your RAM.**

Built with [Tauri 2](https://tauri.app) (Rust) and plain TypeScript: no Electron, no UI framework.

![Lumen Explorer grid view](docs/grid.png)

</div>

---

## Why

If you know File Explorer, you already know this app: same layout, same menus, same shortcuts, your own Windows icons and accent colour. But File Explorer can't play a video, can't tell you which files are duplicates, and has no idea what to do with a folder of 500 random downloads. Lumen Explorer does all of that, ships as a ~4 MB executable, and uses the system WebView2 runtime instead of bundling Chromium.

## Features

### Everything File Explorer does
![Details view](docs/details.png)

- **Same layout**: tabs in the title bar (Mica on Windows 11), address bar with breadcrumb menus, command bar, navigation tree, details / preview pane, status bar, light and dark mode
- **All eight views** (extra large icons to Content), compact view, item check boxes, rubber-band selection, per-folder view memory
- **Home** (your Quick access and recent files), **This PC** with drive capacities, **Gallery**, **Network** and a working **Recycle Bin** (restore, empty)
- **Real Windows file operations**: the system progress window, "Replace or skip files", permission prompts, and `Ctrl+Z` / `Ctrl+Y` for copy, move, rename, delete and new items
- **The Windows clipboard**: cut, copy and paste files to and from any app
- **Modern context menu** with Open with, Share, Pin, Run as administrator, Print, Rotate, Compress to ZIP and Extract All, plus **Show more options** for the classic menu with all your installed extensions
- **Inline rename** (`Tab` continues to the next file), New ▸ with your registered file types, Create shortcut, the Windows Properties window
- **Columns**: add, reorder, resize and filter them, including photo, video and music properties; sort and group by anything
- Address bar accepts paths, `%VARS%`, `shell:` names, URLs and commands such as `cmd`
- Drag and drop with copy / move / link keys, right-button drag, drops on tabs and the navigation tree, and in and out of other apps
- Folder Options, map network drive, multiple windows

![Context menu](docs/menu.png)

### Extras
- **Virtualized list** that stays smooth with 100,000+ files
- **Command palette** (`Ctrl+K`) for every action, recent folders, places and paths
- **Live refresh**: the folder updates when files change on disk
- Folder sizes, recent folders, "Open in Terminal" and "Open in VS Code"
- Optional set of about 80 custom file-type icons, including Roblox (`.rbxl`, `.rbxm`, `.luau`) and Minecraft (`.mcworld`, `.schem`, `.mcpack`…): View → Show → Lumen icons

### Smarter sorting and search
- Natural sort order (`file2` before `file10`) with folders first
- Instant filter as you type, with tokens: `*.mp4`, `kind:video`, `ext:java,kt`, `size>10mb`, `date:week`, `-draft`
- The same tokens work for recursive subfolder search (`Enter`)

### Media built in
![Custom video player with subtitles](docs/player.png)

![Audio player](docs/audio.png)

- **Custom video and audio players**: glassy play/pause, ±10 s, a seek bar with hover time preview, volume, speed, captions, picture-in-picture and fullscreen, plus an audio card with cover art and shuffle/repeat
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

1. Download **`Lumen Explorer_x.y.z_x64-setup.exe`** (about 1.4 MB) from the [Releases](../../releases) page.
2. Double-click it and click through the installer. It installs for your user account only, so it doesn't need admin rights.
3. Open **Lumen Explorer** from the Start menu.

Windows 10/11 (x64). If WebView2 is missing (rare on Windows 10, built into Windows 11), the installer downloads it automatically. Uninstall from **Settings → Apps** like any other app.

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
| New tab / close tab / go to tab 1–9 | `Ctrl+T` / `Ctrl+W` / `Ctrl+1`…`9` |
| New window | `Ctrl+N` |
| Back / forward / up | `Alt+←` / `Alt+→` / `Alt+↑` |
| Address bar / address history / search | `Ctrl+L` / `F4` / `Ctrl+F` |
| Extra large icons … Content view | `Ctrl+Shift+1`…`8` |
| Step through views | `Ctrl+wheel`, `Ctrl+=` / `Ctrl+-` |
| Details pane / preview pane | `Alt+Shift+P` / `Alt+P` |
| Undo / redo | `Ctrl+Z` / `Ctrl+Y` |
| Rename / batch rename | `F2` (2+ selected = batch) |
| Delete / delete permanently | `Delete` / `Shift+Delete` |
| New folder | `Ctrl+Shift+N` |
| Properties | `Alt+Enter` |
| Classic Windows menu | `Shift+F10` or `Shift`+right-click |
| AI Sort / Ask AI | `Ctrl+Shift+A` / `Ctrl+Shift+Q` |
| Terminal here / VS Code | ``Ctrl+` `` / `Ctrl+Shift+E` |
| Full screen | `F11` |

## How it stays light

- **No bundled browser.** The UI runs in the system WebView2, and the binary is about 3.7 MB.
- **Lean WebView2 settings.** No spare renderer process, background networking, translation or sync; WebView2 is asked to trim memory while the window is minimized.
- **Few dependencies.** Drag-out, the Recycle Bin, folder watching, zip listing and PNG encoding are written directly against Windows APIs instead of extra crates.
- **No framework.** Plain DOM with recycled, virtualized rows; one SVG sprite for all icons.
- **Media streams** over Tauri's asset protocol with HTTP range requests and is never copied into JS memory.
- **Thumbnails** come from the Windows shell on two background threads and are cached as PNGs on disk, with no in-memory cache.
- **Players release** their decoders as soon as you move on.

## Project layout

```
src/                 TypeScript frontend (no framework)
  shell/             tabs, navigation pane, virtual list, menus, pages, undo, keyboard, drag & drop
  media/             preview pane, full-screen viewer, player
  ai/                AI Sort and Ask AI prompt builders + modal
  tools/             batch rename, duplicates, disk usage, zip viewer
  ui/                shared helpers and the SVG icon sprite
  api.ts             the typed IPC contract with the backend
src-tauri/src/       Rust backend
  fs_ops.rs          listing, search, create/rename, text preview
  shell.rs           Windows shell: file operations, context menu, clipboard, Open with, properties
  recycle.rs         Recycle Bin listing and restore
  archive.rs         compress / extract
  theme.rs           accent colour, New menu templates, drives
  plan.rs            AI plan parsing, validation, apply + undo journal
  thumbs.rs          Windows shell thumbnails and icons + disk cache (thumb:// protocol)
  tools.rs           folder sizes, duplicates, disk usage, batch rename, zip
  watch.rs           folder watcher for live refresh
```

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
