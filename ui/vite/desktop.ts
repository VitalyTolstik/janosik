import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const ui = path.resolve(import.meta.dirname, "..");
const repo = path.dirname(ui);
const desktop = path.join(ui, "src/desktop");

// Use a separate input document. No public PWA assets, server proxy, service
// worker or web recovery script should be present in the embedded WebView.
export default defineConfig({
  root: desktop,
  publicDir: false,
  envDir: false,
  define: { "import.meta.env.VITE_API_URL": JSON.stringify("/api/v1") },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "desktop-module-boundary",
      generateBundle(_, bundle) {
        for (const asset of Object.values(bundle)) {
          if (asset.type !== "chunk") continue;
          for (const id of Object.keys(asset.modules)) {
            const name = id.replaceAll("\\", "/");
            if (
              /\/src\/(admin|pwa|share)\//u.test(name) ||
              /\/utils\/(browser-diagnostics|failure-diagnostics|client-transport)\.ts$/u.test(
                name,
              ) ||
              /\/node_modules\/(uplot|react-otp-input)\//u.test(name)
            )
              this.error(`Unexpected web module in desktop build: ${name}`);
          }
        }
      },
    },
  ],
  resolve: {
    alias: {
      "@/utils/client-transport": path.join(desktop, "transport.ts"),
      "@/utils/browser-diagnostics": path.join(desktop, "local-errors.ts"),
      "@/utils/failure-diagnostics": path.join(desktop, "local-errors.ts"),
      "@/pwa/register-sw": path.join(desktop, "local-errors.ts"),
      "@": path.join(ui, "src"),
      "@janosik/brand": path.join(repo, "brand/src"),
      "@janosik/shared": path.join(repo, "shared/src"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    fs: {
      allow: [
        ui,
        path.join(repo, "brand/src"),
        path.join(repo, "shared/src"),
        path.join(repo, "node_modules"),
      ],
    },
  },
  build: {
    outDir: path.join(ui, "dist-desktop"),
    emptyOutDir: true,
  },
});
