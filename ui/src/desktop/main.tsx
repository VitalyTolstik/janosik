import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import "@/index.css";

import { DesktopApp } from "./DesktopApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <ThemeProvider>
        <DesktopApp />
      </ThemeProvider>
    </I18nProvider>
  </StrictMode>,
);
