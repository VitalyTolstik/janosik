import { useEffect, useState } from "react";

/** Use the deadline so a suspended tab catches up when it can run again. */
export function useRetryCountdown() {
  const [retry, setRetry] = useState<{ deadline: number; seconds: number }>();
  const deadline = retry?.deadline;

  useEffect(() => {
    if (deadline === undefined) return;
    const timer = window.setInterval(() => {
      const seconds = Math.ceil((deadline - Date.now()) / 1000);
      setRetry((current) => {
        if (current?.deadline !== deadline) return current;
        if (seconds <= 0) return undefined;
        return seconds === current.seconds ? current : { deadline, seconds };
      });
    }, 250);
    return () => window.clearInterval(timer);
  }, [deadline]);

  return {
    seconds: retry?.seconds ?? 0,
    waitUntil(deadline: number) {
      const seconds = Math.ceil((deadline - Date.now()) / 1000);
      if (Number.isFinite(seconds) && seconds > 0)
        setRetry({ deadline, seconds });
    },
  };
}
