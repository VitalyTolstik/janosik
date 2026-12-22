import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const ui = path.resolve(import.meta.dirname, "..");
const repo = path.dirname(ui);

// Use a separate input document. No public PWA assets, server proxy, service
// worker or web recovery script should be present in the embedded WebView.
export default defineConfig({
  root: path.join(ui, "src/desktop"),
  publicDir: false,
  envDir: false,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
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
