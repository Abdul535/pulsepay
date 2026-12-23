import { useEffect, useRef, useState } from 'react';

/** Poll fn every `ms`. Returns latest data, error, and a manual refresh. */
export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    const run = () => fnRef.current().then((d) => { if (alive) { setData(d); setError(null); } }).catch((e) => alive && setError(String(e.message ?? e)));
    run();
    const id = setInterval(run, ms);
    return () => { alive = false; clearInterval(id); };
  }, [ms, tick, ...deps]);
  return { data, error, refresh: () => setTick((t) => t + 1) };
}
