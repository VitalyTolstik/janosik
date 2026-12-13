import { env } from "@/config/env";

// Keep this base aligned with Vite's UI_BASE for deep links and OAuth.
/** Without a trailing slash: `""` at the root, `"/app"` otherwise. */
export function appBasePath(): string {
  const trimmed = env.UI_BASE.trim().replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "" : `/${trimmed}`;
}

/** With a trailing slash: `"/"` at the root, `"/app/"` otherwise. */
export function appBasePrefix(): string {
  return `${appBasePath()}/`;
}
