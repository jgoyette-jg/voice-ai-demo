/**
 * Polls an API read every `intervalMs` while the tab is visible, and once more as soon as it becomes
 * visible again. Keeps the last good data when a poll fails, so the page can show it as out of date
 * instead of blanking it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiResult } from '../../lib/http.ts';

export type PollFailure = Extract<ApiResult<unknown>, { ok: false }>;

export interface Poll<T> {
  data: T | null;
  /** The latest failure; cleared by the next success. */
  error: PollFailure | null;
  loading: boolean;
  /** Browser time of the last successful answer. */
  updatedAt: number | null;
  refresh(): void;
}

export function usePoll<T>(load: (() => Promise<ApiResult<T, unknown>>) | null, intervalMs: number, key: string): Poll<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<PollFailure | null>(null);
  const [loading, setLoading] = useState(load !== null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const inFlight = useRef(false);
  const generation = useRef(0);

  const run = useCallback(() => {
    const fn = loadRef.current;
    if (!fn || inFlight.current) return;
    inFlight.current = true;
    const gen = generation.current;
    setLoading(true);
    void fn().then((r) => {
      inFlight.current = false;
      if (gen !== generation.current) return;
      setLoading(false);
      if (r.ok) {
        setData(r.data);
        setError(null);
        setUpdatedAt(Date.now());
      } else setError(r as PollFailure);
    });
  }, []);

  useEffect(() => {
    // A new key is a new resource: forget what the old one returned.
    generation.current += 1;
    inFlight.current = false;
    setData(null);
    setError(null);
    setUpdatedAt(null);
    if (!loadRef.current) {
      setLoading(false);
      return;
    }
    run();
    const tick = setInterval(() => {
      if (document.visibilityState === 'visible') run();
    }, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible') run();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [key, intervalMs, run]);

  return { data, error, loading, updatedAt, refresh: run };
}
