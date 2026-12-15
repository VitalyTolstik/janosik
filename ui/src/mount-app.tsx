import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App, { createAppRouter } from "./App";
import type { MountOptions } from "./extensions/contract.js";
import { prepareSlots, SlotsContext } from "./extensions/slots";
import { defaultI18n, ensureLocale } from "./i18n/i18n";
import { registerServiceWorker } from "./pwa/register-sw";
import { setAppBase } from "./utils/app-path";

export type * from "./extensions/contract.js";

/** Mount one document. The application owns the router, providers and worker. */
export async function mountApp({
  slots,
  base,
  locale,
}: MountOptions): Promise<void> {
  // Leave the startup recovery document visible if the stylesheet failed.
  if (
    !getComputedStyle(document.documentElement)
      .getPropertyValue("--background")
      .trim()
  )
    return;

  setAppBase(base);
  const extensions = prepareSlots(slots);
  if (locale && (await ensureLocale(locale)))
    await defaultI18n.changeLanguage(locale);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <SlotsContext.Provider value={extensions}>
        <App router={createAppRouter()} />
      </SlotsContext.Provider>
    </StrictMode>,
  );
  registerServiceWorker();
}
