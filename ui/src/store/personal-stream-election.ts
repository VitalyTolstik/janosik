/**
 * HTTP LAN origins have BroadcastChannel but no Web Locks. Ask for the
 * existing reader before opening an SSE socket. Simultaneous readers settle
 * on one id, and a missed goodbye (crash, freeze) expires after three beats.
 * Only coordination messages cross the channel, never account data.
 */
export function electPersonalReader(
  channel: BroadcastChannel,
  signal: AbortSignal,
  setReader: (active: boolean) => void,
): void {
  const id = crypto.getRandomValues(new Uint32Array(2)).join("-");
  const beat = 5_000;
  let reader: string | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let paused = false;

  function announce() {
    channel.postMessage(`reader:${id}`);
    clearTimeout(timer);
    timer = setTimeout(announce, beat);
  }

  function discover() {
    reader = undefined;
    channel.postMessage("discover");
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        reader = id;
        announce();
        setReader(true);
      },
      100 + Math.random() * 150,
    );
  }

  function receive({ data }: MessageEvent<unknown>) {
    if (paused || typeof data !== "string") return;
    if (data === "discover" && reader === id) return announce();
    if (reader && data === `left:${reader}`) return discover();
    if (!/^reader:\d{1,10}-\d{1,10}$/.test(data)) return;
    const other = data.slice("reader:".length);
    if (reader === id && id < other) return announce();
    if (reader === id) setReader(false);
    reader = other;
    clearTimeout(timer);
    timer = setTimeout(discover, 3 * beat);
  }

  function pause() {
    paused = true;
    clearTimeout(timer);
    if (reader === id) {
      channel.postMessage(`left:${id}`);
      setReader(false);
    }
    reader = undefined;
  }

  function resume() {
    if (!paused) return;
    paused = false;
    discover();
  }

  channel.addEventListener("message", receive);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", resume);
  signal.addEventListener(
    "abort",
    () => {
      pause();
      channel.removeEventListener("message", receive);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", resume);
    },
    { once: true },
  );
  discover();
}
