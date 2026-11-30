// Lumen Explorer entry point.
import "./theme.css";
import { api } from "./api";
import { App } from "./shell/app";
import { installIcons } from "./ui/icons";

async function boot(): Promise<void> {
  // Browser-only dev preview (no Tauri backend): install a fake IPC. Stripped from production.
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    await import("./shell/devmock");
  }
  installIcons();
  // accent colour and Mica (Windows 11) come from the system
  await api.systemLook().then((l) => {
    const r = document.documentElement;
    r.style.setProperty("--accent-dark", l.accentDark);
    r.style.setProperty("--accent-light", l.accentLight);
    r.classList.toggle("mica", l.build >= 22000 && !import.meta.env.DEV);
  }, () => {});
  const app = new App(document.getElementById("app")!);
  await app.start();
}

void boot();
