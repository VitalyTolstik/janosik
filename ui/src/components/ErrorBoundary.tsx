import {
  Component,
  useEffect,
  useId,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { Download, RotateCcw, Trash2 } from "lucide-react";

import { recordBrowserIncident } from "@/utils/browser-diagnostics";
import { Button } from "@/components/ui/button";
import { failureDiagnostics } from "@/utils/failure-diagnostics";
import { ErrorScreen } from "@/components/errors/ErrorScreen";
import { RecoveryNotice } from "@/components/errors/RecoveryNotice";
import {
  makeResetBackup,
  readAppStorage,
  sameAppStorage,
} from "@/components/errors/reset-backup";
import resetEn from "@/locales/en/reset-recovery.json";
import resetRu from "@/locales/ru/reset-recovery.json";
import { downloadTextFile, timestampedFilename } from "@/utils/download";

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
 * Resetting requires explicit confirmation after reading a matching backup
 * file from disk. A download request alone cannot establish that it was saved.
 */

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
  onError?: () => void;
}

interface ErrorBoundaryState {
  failed: boolean;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (import.meta.env.DEV)
      console.error("Janosik crashed:", error, info.componentStack);
    const failure = failureDiagnostics(error);
    if (failure.kind === "browser" && !failure.requestId) {
      recordBrowserIncident("browser.react", {
        cause: error,
        deduplicate: false,
      });
    }
    this.props.onError?.();
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (this.state.failed) {
      if (this.props.compact === true) {
        return (
          <CompactFallback
            onReset={
              this.props.onReset === undefined
                ? undefined
                : () => {
                    this.setState({ failed: false });
                    this.props.onReset?.();
                  }
            }
          />
        );
      }
      return <ErrorFallback />;
    }
    return this.props.children;
  }
}

/** Small, self-contained fallback for a section/dialog subtree. */
function CompactFallback({ onReset }: { onReset?: () => void }) {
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
    />
  );
}

function ErrorFallback() {
  const [confirming, setConfirming] = useState(false);
  const resetButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const russian = document.documentElement.lang.toLowerCase().startsWith("ru");
  const copy = russian ? resetRu : resetEn;

  useEffect(() => {
    if (!confirming && restoreFocus.current) resetButton.current?.focus();
  }, [confirming]);

  return (
    <ErrorScreen
      recovery={
        <Button
          ref={resetButton}
          variant="ghost"
          className="mt-4 text-muted-foreground"
          data-testid="error-reset"
          onClick={() => setConfirming(true)}
        >
          <Trash2 className="size-4" aria-hidden="true" />
          {copy.open}
        </Button>
      }
      confirmation={
        confirming ? (
          <ResetConfirmation
            copy={copy}
            onCancel={() => {
              restoreFocus.current = true;
              setConfirming(false);
            }}
          />
        ) : undefined
      }
    />
  );
}

function ResetConfirmation({
  copy,
  onCancel,
}: {
  copy: typeof resetEn;
  onCancel: () => void;
}) {
  const instructionsId = useId();
  const downloadRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [snapshot, setSnapshot] = useState(readAppStorage);
  const [backup, setBackup] = useState<ReturnType<
    typeof makeResetBackup
  > | null>(null);
  const [verification, setVerification] = useState<
    "idle" | "checking" | "mismatch" | "verified"
  >("idle");
  const [issue, setIssue] = useState<
    "unavailable" | "downloadFailed" | "changed" | "resetFailed" | null
  >(null);
  const empty = snapshot?.length === 0;
  const canErase = empty || verification === "verified";

  useEffect(() => {
    (downloadRef.current ?? cancelRef.current)?.focus();
  }, [empty]);

  const handleDownload = () => {
    const current = readAppStorage();
    setSnapshot(current);
    setBackup(null);
    setVerification("idle");
    setIssue(null);
    if (current === null) {
      setIssue("unavailable");
      return;
    }
    if (current.length === 0) return;
    try {
      const next = makeResetBackup(current);
      downloadTextFile(
        timestampedFilename("janosik-before-reset"),
        next.payload,
      );
      setBackup(next);
    } catch {
      setIssue("downloadFailed");
    }
  };

  const verifyBackup = async (file: File) => {
    if (backup === null) return;
    setVerification("checking");
    setIssue(null);
    try {
      const matches =
        file.size === backup.bytes && (await file.text()) === backup.payload;
      setVerification(matches ? "verified" : "mismatch");
    } catch {
      setVerification("mismatch");
    }
  };

  const handleErase = () => {
    if (!canErase || snapshot === null) return;
    const current = readAppStorage();
    if (current === null || !sameAppStorage(current, snapshot)) {
      setSnapshot(current);
      setBackup(null);
      setVerification("idle");
      setIssue(current === null ? "unavailable" : "changed");
      return;
    }

    try {
      for (const [key] of snapshot) localStorage.removeItem(key);
    } catch {
      setIssue("resetFailed");
      return;
    }
    window.location.reload();
  };

  return (
    <div className="mt-5 space-y-3">
      <h1 className="text-xl font-semibold">{copy.title}</h1>
      <p id={instructionsId} className="text-ui-body text-muted-foreground">
        {empty ? copy.empty : copy.instructions}
      </p>
      {!empty && (
        <>
          <Button
            ref={downloadRef}
            aria-describedby={instructionsId}
            variant="outline"
            className="min-h-11"
            data-testid="error-reset-download"
            disabled={verification === "checking"}
            onClick={handleDownload}
          >
            <Download className="size-4" aria-hidden="true" />
            {copy.download}
          </Button>
          {backup !== null && (
            <label className="block space-y-1 text-ui-body">
              <span>{copy.select}</span>
              <input
                type="file"
                className="block w-full min-w-0 rounded-md border border-input text-ui-body file:mr-2 file:min-h-11 file:border-0 file:bg-hover file:px-3 file:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                disabled={verification === "checking"}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void verifyBackup(file);
                }}
              />
            </label>
          )}
        </>
      )}
      {verification === "checking" && <p role="status">{copy.checking}</p>}
      {verification === "verified" && (
        <p role="status">
          {backup?.importable ? copy.verified : copy.verifiedRaw}
        </p>
      )}
      {(issue !== null || verification === "mismatch") && (
        <p role="alert" className="text-ui-body text-destructive">
          {issue === null ? copy.mismatch : copy[issue]}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          ref={cancelRef}
          aria-describedby={empty ? instructionsId : undefined}
          variant="outline"
          className="min-h-11"
          onClick={onCancel}
        >
          {copy.cancel}
        </Button>
        <Button
          variant="destructive"
          className="min-h-11"
          data-testid="error-reset-confirm"
          disabled={!canErase}
          onClick={handleErase}
        >
          <Trash2 className="size-4" aria-hidden="true" />
          {copy.erase}
        </Button>
      </div>
    </div>
  );
}
