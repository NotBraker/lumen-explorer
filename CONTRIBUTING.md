# Contributing to Lumen Explorer

Thanks for helping out! A few things keep this project fast and easy to work on.

## Setup

See [Build from source](README.md#build-from-source). `npm run tauri dev` gives you hot reload for the frontend; Rust changes rebuild automatically.

You can also run the frontend alone in a browser with `npm run dev`. A dev-only mock backend (`src/shell/devmock.ts`) kicks in when Tauri isn't present. It is stripped from production builds.

## Ground rules

- **Performance first.** The list is virtualized: never render one DOM node per file, and never re-render the whole list on selection changes. Media must stream via `api.mediaUrl()`; never send file bytes over IPC.
- **No UI frameworks or heavy dependencies.** Plain TypeScript + DOM. New npm or crate dependencies need a good reason.
- **The IPC contract lives in two places:** `src/api.ts` (TypeScript) and `src-tauri/src/model.rs` + `lib.rs` (Rust). Change both together.
- **Anything that touches files must be safe.** Validate paths in Rust, never delete permanently (use the Recycle Bin), and journal bulk moves so they can be undone.
- **Blocking filesystem work** runs off the async runtime (see the `blocking()` helper in `lib.rs`).

## Before opening a PR

```bash
npm run typecheck
npm run build
cd src-tauri
cargo test
cargo clippy --all-targets
```

CI runs the same checks on every pull request.

## Adding a file-type icon

Icons are drawn in code in `src/ui/icons.ts`. For a language or format badge, one line is usually enough:

```ts
lang("ext1 ext2", "LABEL", "#backgroundColor", "#optionalTextColor");
```

If the file type should also group and filter by kind, add the extension to `src/kinds.ts`.
