import { useEffect, useState } from "react";

/** Relative times ("3m") move on their own. */
const CLOCK_TICK_MS = 30_000;

/** `fixed` when given (captures, tests); otherwise the current time, refreshed every 30 s. */
export function useClock(fixed?: number): number {
  const [clock, setClock] = useState(() => fixed ?? Date.now());
  useEffect(() => {
    if (fixed !== undefined) return;
    const timer = setInterval(() => setClock(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [fixed]);
  return fixed ?? clock;
}
