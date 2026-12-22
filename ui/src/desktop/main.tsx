import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import "@/index.css";

import { DesktopStart } from "./DesktopStart";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <ThemeProvider>
        <DesktopStart />
      </ThemeProvider>
    </I18nProvider>
  </StrictMode>,
);
