/**
 * A polled admin read. Keeps the last good data through a failed refresh (shown as 'not updated'),
 * and never polls a route that answered 401, 503 or missing: those wait for the person.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiResult } from '../../lib/http.ts';

export type AdminFailure = Extract<ApiResult<unknown>, { ok: false }>;

export interface AdminResource<T> {
  data: T | null;
  /** The last failure, cleared by the next success. */
  failure: AdminFailure | null;
  loading: boolean;
  /** Browser ms of the last good answer. */
  at: number | null;
  reload(): Promise<void>;
}

/** 401/503/missing mean nobody can read this until something changes: the gate shows why. */
export const isAccessFailure = (f: AdminFailure | null): boolean => !!f && (f.missing || f.status === 401 || f.status === 503);

export function useAdminResource<T>(fetcher: () => Promise<ApiResult<T>>, pollMs: number | null): AdminResource<T> {
  const [data, setData] = useState<T | null>(null);
  const [failure, setFailure] = useState<AdminFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [at, setAt] = useState<number | null>(null);
  const live = useRef(true);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;
  const inFlight = useRef<Promise<void> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async (): Promise<void> => {
    if (inFlight.current) return inFlight.current;
    if (timer.current) clearTimeout(timer.current);
    setLoading(true);
    const p = (async () => {
      const r = await fetchRef.current();
      if (!live.current) return;
      setLoading(false);
      if (r.ok) {
        setData(r.data);
        setFailure(null);
        setAt(Date.now());
      } else {
        setFailure(r);
        if (isAccessFailure(r)) setData(null);
      }
      if (pollMs && (r.ok || !isAccessFailure(r))) timer.current = setTimeout(() => void load(), pollMs);
    })();
    inFlight.current = p;
    try {
      await p;
    } finally {
      inFlight.current = null;
    }
  }, [pollMs]);

  useEffect(() => {
    live.current = true;
    void load();
    return () => {
      live.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  return { data, failure, loading, at, reload: load };
}
