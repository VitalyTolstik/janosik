/** Owned by one desktop profile. Only the local API lifecycle changes this. */
export class LocalTransport {
  private ready = false;
  private readonly listeners = new Set<() => void>();

  isReady = (): boolean => this.ready;

  setReady(value: boolean): void {
    if (value === this.ready) return;
    this.ready = value;
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  waitForChange(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        unsubscribe();
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const unsubscribe = this.subscribe(finish);
      signal.addEventListener("abort", finish);
    });
  }
}

// A desktop document belongs to exactly one profile. There is no shared
// readiness state between windows or between the web and desktop entries.
export const localTransport =
  import.meta.env.MODE === "desktop" ? new LocalTransport() : undefined;

/** Network connectivity says nothing about an embedded loopback server. */
export function isTransportReady(local = localTransport): boolean {
  return local ? local.isReady() : globalThis.navigator?.onLine !== false;
}

export function subscribeToTransport(
  listener: () => void,
  local = localTransport,
) {
  if (local) return local.subscribe(listener);
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}
