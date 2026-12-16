const INTERVAL_MS = 5 * 60_000;

/**
 * Replay unclaimed work on startup. Subsequent sweeps skip recent rows so
 * the submitting worker gets the first attempt. Schedule after completion
 * to avoid accumulating overlapping scans when the database is slow.
 */
export class PendingRecovery {
  private timer?: NodeJS.Timeout;
  private started = false;
  private stopped = false;

  get active(): boolean {
    return this.started && !this.stopped;
  }

  start(
    recover: (cutoff: Date | undefined) => Promise<void>,
    onError: () => void,
  ): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const run = async (startup: boolean): Promise<void> => {
      try {
        await recover(startup ? undefined : new Date(Date.now() - INTERVAL_MS));
      } catch {
        onError();
      } finally {
        if (this.active) {
          this.timer = setTimeout(() => void run(false), INTERVAL_MS);
          this.timer.unref();
        }
      }
    };
    void run(true);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
