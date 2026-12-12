import { SupportCode } from "@/components/errors/SupportDiagnostics";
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
  {
    children: ReactNode;
    fallback: ReactNode;
    logContext?: string;
    onFailure?: (requestId?: string) => void;
  },
  { failed: boolean; requestId?: string }
> {
  state: { failed: boolean; requestId?: string } = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (import.meta.env.DEV)
      console.error(
        this.props.logContext ?? "Lazy chunk failed:",
        error,
        info.componentStack,
      );
    const requestId = recordBrowserIncident("browser.chunk", {
      cause: error,
      deduplicate: false,
    });
    if (this.props.onFailure) this.props.onFailure(requestId);
    else this.setState({ requestId });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <>
        {this.props.fallback}
        {this.state.requestId ? (
          <div className="p-2">
            <SupportCode requestId={this.state.requestId} />
          </div>
        ) : null}
      </>
    );
  }
}
