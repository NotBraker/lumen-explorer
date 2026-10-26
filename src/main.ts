// Lumen Explorer entry point.
import "./theme.css";
import { App } from "./shell/app";
import { installIcons } from "./ui/icons";

async function boot(): Promise<void> {
  // Browser-only dev preview (no Tauri backend): install a fake IPC. Stripped from production.
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    await import("./shell/devmock");
  }
  installIcons();
  const app = new App(document.getElementById("app")!);
  await app.start();
}

void boot();
