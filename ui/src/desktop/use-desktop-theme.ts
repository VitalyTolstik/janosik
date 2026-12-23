import { useEffect, useState } from "react";
import { useTheme, type Theme } from "@/hooks/use-theme";

type ThemeChoice = Theme | "system";
const systemKey = "janosik-desktop-system-theme";
const trayKey = "janosik-desktop-keep-in-tray";

function storedFlag(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storeFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Keep this session's preferences if the webview storage is unavailable.
  }
}

export function readTrayPreference() {
  const saved = storedFlag(trayKey);
  return saved === "true" || saved === "false" ? saved === "true" : null;
}

export function saveTrayPreference(enabled: boolean) {
  storeFlag(trayKey, enabled);
}

// Keep listening while the panel is closed. The shared provider persists
// the resolved palette, so remember the choice to follow the OS separately.
export function useDesktopTheme() {
  const { theme, setTheme } = useTheme();
  const [system, setSystem] = useState(() => storedFlag(systemKey) === "true");
  useEffect(() => {
    if (!system) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setTheme(media.matches ? "dark" : "light");
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [setTheme, system]);
  function choose(next: ThemeChoice) {
    storeFlag(systemKey, next === "system");
    setSystem(next === "system");
    if (next !== "system") setTheme(next);
  }
  const choice: ThemeChoice = system ? "system" : theme;
  return { choice, choose };
}
