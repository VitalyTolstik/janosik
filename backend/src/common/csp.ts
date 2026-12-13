import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Our UI build and recovery documents emit plain inline script blocks.
 * Only these exact markers in a trusted, explicitly selected build file
 * grant a hash. External, JSON and attributed scripts grant nothing.
 */
export function inlineScriptHashes(files: string[]): string[] {
  const hashes = new Set<string>();
  const open = "<script>";
  const close = "</script>";
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const html = fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
    let offset = 0;
    while (offset < html.length) {
      const start = html.indexOf(open, offset);
      if (start < 0) break;
      const body = start + open.length;
      const end = html.indexOf(close, body);
      if (end < 0) break;
      if (end > body) {
        const digest = createHash("sha256")
          .update(html.slice(body, end), "utf8")
          .digest("base64");
        hashes.add(`'sha256-${digest}'`);
      }
      offset = end + close.length;
    }
  }
  return [...hashes].sort();
}

/** Shared by Helmet and the nginx configuration generator. */
export function frontendCspDirectives(appDir: string) {
  const files = appDir.trim() ? [path.resolve(appDir, "index.html")] : [];
  return {
    "script-src": ["'self'", ...inlineScriptHashes(files)],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:"],
    "media-src": ["'self'", "blob:"],
    "connect-src": ["'self'"],
    "worker-src": ["'self'", "blob:"],
    "font-src": ["'self'", "data:"],
    "upgrade-insecure-requests": null,
  };
}
