/**
 * Small loaders for the History area: one ApiResult per key, re-fetched on reload, ignoring answers
 * that arrive after the key changed. The events cache feeds the list's flags column without
 * re-asking for calls that already ended (their timeline no longer changes).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { getCallEvents, type ApiResult } from '../../lib/api.ts';
import type { CallEventRow, CallSummary } from '../../lib/types.ts';
import { eventFlags, type EventFlags } from './words.ts';

export interface Loaded<T> {
  result: ApiResult<T> | null;
  loading: boolean;
  reload: () => void;
}

/**
 * `key` null means do not load. A new key clears the previous result, unless it is in the same
 * `group` (a newer version of the same call): then the old answer stays on screen until the new one lands.
 */
export function useApi<T>(key: string | null, load: () => Promise<ApiResult<T>>, opts: { group?: string } = {}): Loaded<T> {
  const group = opts.group ?? null;
  const [state, setState] = useState<{ key: string | null; group: string | null; result: ApiResult<T> | null; loading: boolean }>({ key: null, group: null, result: null, loading: false });
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (key === null) return;
    let live = true;
    setState((s) => ({ key, group, result: s.key === key || (group !== null && s.group === group) ? s.result : null, loading: true }));
    void loadRef.current().then((result) => {
      if (live) setState({ key, group, result, loading: false });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const current = state.key === key || (group !== null && state.group === group && key !== null);
  return { result: current ? state.result : null, loading: key !== null && (state.key !== key || state.loading), reload };
}

export type FlagsEntry = { status: 'ok'; flags: EventFlags } | { status: 'missing' } | { status: 'error' };

const flagsCache = new Map<string, FlagsEntry>();
const cacheKey = (c: CallSummary) => (c.state === 'ended' ? c.id : `${c.id}:${c.version ?? c.updatedAt}`);

/** Refused-event and lost-interpreter counts for each listed call, four requests at a time. */
export function useEventFlags(calls: CallSummary[]): Map<string, FlagsEntry> {
  const [, bump] = useState(0);
  const wanted = calls.map(cacheKey).join('|');
  useEffect(() => {
    let live = true;
    const todo = calls.filter((c) => !flagsCache.has(cacheKey(c)));
    let next = 0;
    let missing = false;
    const worker = async () => {
      while (live && next < todo.length && !missing) {
        const c = todo[next++]!;
        const r = await getCallEvents(c.id);
        const entry: FlagsEntry = r.ok ? { status: 'ok', flags: eventFlags(r.data as CallEventRow[]) } : r.missing ? { status: 'missing' } : { status: 'error' };
        if (entry.status === 'missing') missing = true;
        if (entry.status !== 'error') flagsCache.set(cacheKey(c), entry);
        if (live) bump((n) => n + 1);
      }
      // The route is not on this API: every row says so, without asking again per row.
      if (missing) for (const c of todo) flagsCache.set(cacheKey(c), { status: 'missing' });
    };
    void Promise.all([worker(), worker(), worker(), worker()]).then(() => live && bump((n) => n + 1));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);
  const out = new Map<string, FlagsEntry>();
  for (const c of calls) {
    const e = flagsCache.get(cacheKey(c));
    if (e) out.set(c.id, e);
  }
  return out;
}
