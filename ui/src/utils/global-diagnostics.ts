import { installGlobalDiagnostics } from "./browser-diagnostics";

// Register before application modules run and remove stale handlers on HMR.
const dispose = installGlobalDiagnostics();
if (import.meta.hot) import.meta.hot.dispose(dispose);
