import { useEffect, useRef, useState } from 'react';

/** Poll fn every `ms`. Returns latest data, error, and a manual refresh. */
export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Keep the latest fn in a ref, so the interval always calls the current closure
  // without restarting the timer on every render.
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true; // ignore late responses after unmount or a deps change (e.g. switching tenant)
    const run = () => fnRef.current().then((d) => { if (alive) { setData(d); setError(null); } }).catch((e) => alive && setError(String(e.message ?? e)));
    run();
    const id = setInterval(run, ms);
    return () => { alive = false; clearInterval(id); };
  }, [ms, tick, ...deps]);
  return { data, error, refresh: () => setTick((t) => t + 1) };
}
