import { Component, type ErrorInfo, type ReactNode } from "react";
import { Download, RotateCcw, Trash2 } from "lucide-react";

import { recordBrowserIncident } from "@/utils/browser-diagnostics";
import { Button } from "@/components/ui/button";
import {
  failureDiagnostics,
  type FailureDiagnostics,
} from "@/utils/failure-diagnostics";
import { SupportDiagnostics } from "@/components/errors/SupportDiagnostics";
import { ErrorScreen } from "@/components/errors/ErrorScreen";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import type { BoardState } from "@janosik/shared";
import { serializeExport } from "@janosik/shared";
import { downloadTextFile, timestampedFilename } from "@/utils/download";
import { readRaw } from "@/utils/storage";
import { BOARD_STORAGE_KEY } from "@janosik/shared";

/**
 * Error boundary — catches render errors below it and shows a branded,
 * theme-aware fallback instead of a blank screen.
 *
 * The fallback is deliberately self-contained: **standalone copy, no
 * i18n, no Radix dialog**. It renders after something below has already
 * crashed, and the crash may well have come from the i18n or dialog layer
 * itself — an error thrown inside a fallback has no boundary left to catch
 * it and takes the whole page down with it. The confirmation step is
 * therefore inlined rather than reusing `ConfirmDialog` (TASK-21.2).
 *
 * Resetting is destructive, so it is gated twice over: an explicit
 * confirmation, and a JSON copy of the stored boards downloaded *before*
 * anything is erased.
 */

const APP_KEY_PREFIXES = ["janosik-", "vortex-"];
/** Give the browser a moment to start the download before the page reloads. */
const RELOAD_DELAY_MS = 400;

interface ErrorBoundaryProps {
  children: ReactNode;
  /**
   * Inline fallback for a subtree (the card dialog, TASK-151/C11): a crash
   * there must not replace the whole app with the reset screen.
   */
  compact?: boolean;
  /**
   * Reset the boundary when this value changes (TASK-156): a compact
   * fallback must not stay pinned for the next card/dialog.
   */
  resetKey?: unknown;
  /**
   * The compact fallback's close action (TASK-156 review): the fallback
   * used to be unclosable — the only way out was reloading the page.
   * The boundary clears its error and calls this; the owner removes what
   * crashed (BoardSection closes the card and clears its URL param).
   * Without it the fallback keeps offering the reload only.
   */
  onReset?: () => void;
  /**
   * Called once after the boundary catches. Owners use it to close a route
   * whose fallback would otherwise render inside an inert mobile page.
   */
  onError?: (failure?: FailureDiagnostics) => void;
}

interface ErrorBoundaryState {
  failed: boolean;
  confirmingReset: boolean;
  failure?: FailureDiagnostics;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { failed: false, confirmingReset: false };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { failed: true, failure: failureDiagnostics(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (import.meta.env.DEV)
      console.error("Janosik crashed:", error, info.componentStack);
    let failure = this.state.failure;
    if (failure?.kind === "browser" && !failure.requestId) {
      const requestId = recordBrowserIncident("browser.react", {
        cause: error,
        deduplicate: false,
      });
      if (requestId) {
        failure = { ...failure, requestId };
        this.setState({ failure });
      }
    }
    this.props.onError?.(failure);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false, confirmingReset: false });
    }
  }

  render() {
    if (this.state.failed) {
      if (this.props.compact === true) {
        return (
          <CompactFallback
            failure={this.state.failure}
            onReset={
              this.props.onReset === undefined
                ? undefined
                : () => {
                    this.setState({ failed: false, confirmingReset: false });
                    this.props.onReset?.();
                  }
            }
          />
        );
      }
      return (
        <ErrorFallback
          confirmingReset={this.state.confirmingReset}
          failure={this.state.failure}
          onConfirmingResetChange={(confirmingReset) =>
            this.setState({ confirmingReset })
          }
        />
      );
    }
    return this.props.children;
  }
}

/** Small, self-contained fallback for a section/dialog subtree. */
function CompactFallback({
  onReset,
  failure,
}: {
  onReset?: () => void;
  failure?: FailureDiagnostics;
}) {
  const russian = document.documentElement.lang.toLowerCase().startsWith("ru");
  return (
    <RecoveryNotice
      kind="warning"
      testId="error-compact"
      className="m-auto max-w-sm"
      title={
        russian
          ? "Не удалось открыть раздел"
          : "This section hit an unexpected error."
      }
      actions={
        <>
          {onReset !== undefined ? (
            <Button
              variant="outline"
              data-testid="error-compact-close"
              onClick={onReset}
            >
              {russian ? "Закрыть" : "Close"}
            </Button>
          ) : null}
          <Button onClick={() => window.location.reload()}>
            <RotateCcw className="h-4 w-4" />
            {russian ? "Обновить" : "Reload"}
          </Button>
        </>
      }
    >
      {failure?.requestId ? <SupportDiagnostics failure={failure} /> : null}
    </RecoveryNotice>
  );
}

/**
 * Download whatever is stored before it is erased: a regular Janosik export
 * (re-importable from the data menu) when the boards still parse, otherwise
 * the raw text as-is — damaged data is still data.
 */
function downloadDataBeforeReset(): void {
  const raw = readRaw(BOARD_STORAGE_KEY);
  if (raw === null) return;
  let payload = raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) payload = serializeExport(parsed as BoardState);
  } catch {
    /* unparsable — fall through and dump the raw text unchanged */
  }
  downloadTextFile(timestampedFilename("janosik-before-reset"), payload);
}

/** Wipe the app's own keys (nothing else) and reload. */
function resetAppData(): void {
  try {
    const keys = Object.keys(localStorage).filter((key) =>
      APP_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)),
    );
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    /* storage unreachable — the reload below is still the best next step */
  }
  window.setTimeout(() => window.location.reload(), RELOAD_DELAY_MS);
}

function ErrorFallback({
  confirmingReset,
  onConfirmingResetChange,
  failure,
}: {
  confirmingReset: boolean;
  onConfirmingResetChange: (confirming: boolean) => void;
  failure?: FailureDiagnostics;
}) {
  const handleReset = () => {
    downloadDataBeforeReset();
    resetAppData();
  };

  const russian = document.documentElement.lang.toLowerCase().startsWith("ru");
  return (
    <ErrorScreen
      failure={failure}
      recovery={
        <Button
          variant="ghost"
          className="mt-4 text-muted-foreground"
          data-testid="error-reset"
          onClick={() => onConfirmingResetChange(true)}
        >
          <Trash2 className="size-4" aria-hidden="true" />
          {russian ? "Сбросить локальные данные" : "Reset data"}
        </Button>
      }
      confirmation={
        confirmingReset ? (
          <div className="mt-5 space-y-3">
            <h1 className="text-xl font-semibold">
              {russian ? "Стереть локальные данные?" : "Erase local data?"}
            </h1>
            <p className="text-ui-body text-muted-foreground">
              {russian
                ? "Сначала скачается JSON-копия досок. Её можно импортировать через меню «Данные и бэкапы»."
                : "A JSON copy is downloaded before the reset. You can import it from the data menu."}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                onClick={() => onConfirmingResetChange(false)}
              >
                {russian ? "Отмена" : "Cancel"}
              </Button>
              <Button
                variant="destructive"
                data-testid="error-reset-confirm"
                onClick={handleReset}
              >
                <Download className="size-4" aria-hidden="true" />
                {russian ? "Скачать копию и стереть" : "Save a copy & erase"}
              </Button>
            </div>
          </div>
        ) : undefined
      }
    />
  );
}
