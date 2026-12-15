import { janosik } from "@janosik/ui/vite";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/app/",
  plugins: [janosik()],
});
