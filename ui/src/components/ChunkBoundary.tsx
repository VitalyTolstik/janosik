import { recordBrowserIncident } from "@/utils/browser-diagnostics";
import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * A failed lazy import must not replace the whole route with the global
 * crash screen. This local boundary keeps the page usable and offers the
 * only reliable recovery for a cached rejected dynamic import: a page reload.
 *
 * Shared by the admin card detail (`CardFieldsChunkBoundary`) and the public
 * share's markdown viewer, so both contours degrade to their own fallback
 * instead of taking the app down.
 */
export class ChunkBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (import.meta.env.DEV)
      console.error("Lazy chunk failed:", error, info.componentStack);
    recordBrowserIncident("browser.chunk");
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
