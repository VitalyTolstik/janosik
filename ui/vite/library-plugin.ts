import { resolve } from "node:path";
import type { Plugin } from "vite";
import { documentRecoveryPlugin } from "./document-recovery.ts";
import { serviceWorkerPlugin } from "./sw-plugin.ts";

export const peers = [
  "react",
  "react-dom",
  "react-router-dom",
  "i18next",
  "react-i18next",
] as const;

/** Run recovery and precaching on the consumer's final, hashed output. */
export function janosik(): Plugin[] {
  return [
    {
      name: "janosik:assets",
      config() {
        return {
          publicDir: resolve(import.meta.dirname, "../public"),
          resolve: { dedupe: [...peers, "react-router"] },
        };
      },
    },
    documentRecoveryPlugin(),
    serviceWorkerPlugin(resolve(import.meta.dirname, "sw.js")),
  ];
}
