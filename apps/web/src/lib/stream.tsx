/**
 * The desk's live view of open calls, from GET /api/events (or the demo stream with ?demo).
 *
 * - Read with fetch, not EventSource, so ': ping' comments count as signs of life.
 * - Live while messages arrive; Reconnecting after an error; Not live (stale) 30 s after the last
 *   message of any kind, which drives StaleOverlay and the 'Claim (may be out of date)' second press.
 * - A 'call' update older (updatedAt) than the one held for that id is dropped.
 * - Ended calls linger 8 s in recentlyEnded (keep() holds one), then drop.
 * - Calls that vanished between two snapshots while not live go to changedWhileStale.
 * - On every snapshot, an open call missing from it (it ended or changed during a short reconnect, so
 *   no 'call' update arrived) is re-read from GET /api/calls/:id, so no tab keeps a stale 'live' copy.
 * - A snapshot never drops a call this connection already sent as a 'call' update, and never reopens a
 *   call that ended at the same or a newer version.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { getCall } from './api.ts';
import { DEMO } from './demo/mode.ts';
import { noteServerTimestamp, useNow } from './time.ts';
import type { CallSummary } from './types.ts';

export const STALE_AFTER_MS = 30_000;
export const ENDED_LINGER_MS = 8_000;

export type StreamStatus = 'connecting' | 'live' | 'reconnecting' | 'stale';

export interface RecentlyEnded {
  call: CallSummary;
  /** Browser time the end arrived. */
  endedAt: number;
  /** Held by 'Keep': does not drop after 8 s. */
  kept: boolean;
}

export interface DeskStream {
  /** Open calls, oldest first. Ended calls are not here; see recentlyEnded. */
  calls: CallSummary[];
  get(id: string): CallSummary | undefined;
  status: StreamStatus;
  /** True once 30 s pass without any message: lists hatch, claims need a second press. */
  stale: boolean;
  hasSnapshot: boolean;
  /** Browser ms of the last message (event or ping), or null before the first. */
  lastMessageAt: number | null;
  recentlyEnded: RecentlyEnded[];
  /** Keep an ended call visible past its 8 s linger. */
  keep(id: string): void;
  dismissEnded(id: string): void;
  /** Calls that ended or left the open list while the desk was not live, found on resync. */
  changedWhileStale: CallSummary[];
  clearChangedWhileStale(): void;
  /** The most recent summary of a call this tab has seen, open or ended (for wrap-up). */
  lastSeen(id: string): CallSummary | undefined;
}

/**
 * True when `incoming` is older than `held`: by version when both carry one (the API's per-call
 * counter, also in the SSE 'id:' line), else by updatedAt. Equal is not older (idempotent re-send).
 */
export function isOlder(incoming: CallSummary, held: CallSummary): boolean {
  if (incoming.version !== undefined && held.version !== undefined) return incoming.version < held.version;
  return incoming.updatedAt < held.updatedAt;
}

type Message ={ type: 'snapshot'; calls: CallSummary[] } | { type: 'call'; call: CallSummary } | { type: 'ping' };

interface Handlers {
  onOpen(): void;
  onMessage(m: Message): void;
  onError(): void;
}

/** Real stream: fetch + manual SSE parsing, reconnecting with backoff. */
function openRealStream(h: Handlers): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let retry = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const dispatch = (event: string, data: string) => {
    try {
      if (event === 'snapshot') h.onMessage({ type: 'snapshot', calls: JSON.parse(data) as CallSummary[] });
      else if (event === 'call') h.onMessage({ type: 'call', call: JSON.parse(data) as CallSummary });
    } catch {
      /* a malformed message is skipped, never fatal */
    }
  };

  const connect = async () => {
    controller = new AbortController();
    try {
      const res = await fetch('/api/events', { signal: controller.signal, headers: { accept: 'text/event-stream' } });
      if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
      retry = 0;
      h.onOpen();
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let sep: number;
        while ((sep = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep).replace(/^\r?\n\r?\n/, '');
          let event = 'message';
          const data: string[] = [];
          let comment = false;
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith(':')) comment = true;
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
            // 'id:' lines (Phase 2, `${callId}:${version}`) need no handling: updatedAt orders updates.
          }
          if (data.length) dispatch(event, data.join('\n'));
          else if (comment) h.onMessage({ type: 'ping' });
        }
      }
      throw new Error('stream closed');
    } catch {
      if (stopped) return;
      h.onError();
      retry += 1;
      timer = setTimeout(() => void connect(), Math.min(5000, 500 * 2 ** Math.min(retry, 4)));
    }
  };
  void connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    controller?.abort();
  };
}

function openDemoStream(h: Handlers): () => void {
  let unsubscribe: (() => void) | null = null;
  let cancelled = false;
  void import('./demo/transport.ts').then((m) => {
    if (cancelled) return;
    h.onOpen();
    m.startDemoQueueTimeline();
    unsubscribe = m.subscribeDemoStream((msg) => h.onMessage(msg));
  });
  return () => {
    cancelled = true;
    unsubscribe?.();
  };
}

const DeskStreamContext = createContext<DeskStream | null>(null);

export interface StreamState {
  open: Map<string, CallSummary>;
  ended: Map<string, RecentlyEnded>;
  seen: Map<string, CallSummary>;
  changed: CallSummary[];
  hasSnapshot: boolean;
  /** Open calls the last snapshot left out, waiting to be re-read with GET /api/calls/:id. */
  recheck: string[];
}
type State = StreamState;

export const EMPTY_STREAM_STATE: StreamState = { open: new Map(), ended: new Map(), seen: new Map(), changed: [], hasSnapshot: false, recheck: [] };

/** One call update: dropped when older than the copy held; an ended call moves to `ended`. */
export function applyCall(prev: StreamState, c: CallSummary, endedAt = Date.now()): StreamState {
  const held = prev.open.get(c.id) ?? prev.ended.get(c.id)?.call ?? (prev.seen.get(c.id)?.state === 'ended' ? prev.seen.get(c.id) : undefined);
  if (held && isOlder(c, held)) return prev; // out of order: drop
  const seen = new Map(prev.seen).set(c.id, c);
  if (c.state === 'ended') {
    const open = new Map(prev.open);
    open.delete(c.id);
    const ended = new Map(prev.ended).set(c.id, { call: c, endedAt: prev.ended.get(c.id)?.endedAt ?? endedAt, kept: prev.ended.get(c.id)?.kept ?? false });
    return { ...prev, open, ended, seen };
  }
  return { ...prev, open: new Map(prev.open).set(c.id, c), seen };
}

/**
 * Folds a snapshot into the state. `sinceOpen`: ids this connection already sent as 'call' updates (the
 * snapshot may have been read before they applied), kept even when the snapshot lacks them. A snapshot
 * copy of a call already ended at that version or later is skipped. Open calls the snapshot leaves out
 * go to `recheck`; `flagVanished` (after a gap or while stale) also lists them in changedWhileStale.
 */
export function mergeSnapshot(prev: StreamState, calls: CallSummary[], sinceOpen: ReadonlySet<string>, flagVanished: boolean): StreamState {
  const open = new Map<string, CallSummary>();
  const seen = new Map(prev.seen);
  for (const c of calls) {
    const seenCopy = prev.seen.get(c.id);
    const ended = prev.ended.get(c.id)?.call ?? (seenCopy?.state === 'ended' ? seenCopy : undefined);
    if (ended && !isOlder(ended, c)) continue;
    const held = prev.open.get(c.id);
    const pick = held && isOlder(c, held) ? held : c;
    open.set(c.id, pick);
    seen.set(c.id, pick);
  }
  for (const [id, c] of prev.open) if (!open.has(id) && sinceOpen.has(id)) open.set(id, c);
  const left = [...prev.open.values()].filter((c) => !open.has(c.id));
  const vanished = prev.hasSnapshot && flagVanished ? left : [];
  return {
    ...prev,
    open,
    seen,
    hasSnapshot: true,
    changed: vanished.length ? [...prev.changed, ...vanished] : prev.changed,
    recheck: left.length ? [...new Set([...prev.recheck, ...left.map((c) => c.id)])] : prev.recheck,
  };
}

export function DeskStreamProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>(EMPTY_STREAM_STATE);
  const [connected, setConnected] = useState<'connecting' | 'open' | 'error'>('connecting');
  const [lastMessageAt, setLastMessageAt] = useState<number | null>(null);
  const lastRef = useRef<number | null>(null);
  const wasStale = useRef(false);
  // Ids sent as 'call' updates on the current connection before its snapshot arrived.
  const sinceOpen = useRef(new Set<string>());
  const snapshotOnConnection = useRef(false);
  const now = useNow(1000);

  const [startedAt] = useState(Date.now);
  // Before the first message, count from mount: an API that never answers goes 'Not live' too.
  const stale = now > 0 && Date.now() - (lastMessageAt ?? startedAt) >= STALE_AFTER_MS;
  if (stale) wasStale.current = true;

  useEffect(() => {
    const touch = () => {
      const t = Date.now();
      lastRef.current = t;
      setLastMessageAt(t);
    };
    const handlers: Handlers = {
      onOpen: () => {
        sinceOpen.current = new Set();
        snapshotOnConnection.current = false;
        setConnected('open');
      },
      onError: () => setConnected('error'),
      onMessage: (m) => {
        const resyncAfterGap = lastRef.current !== null && Date.now() - lastRef.current >= STALE_AFTER_MS;
        touch();
        if (m.type === 'ping') return;
        if (m.type === 'snapshot') {
          const flagVanished = resyncAfterGap || wasStale.current;
          const ids = sinceOpen.current;
          wasStale.current = false;
          snapshotOnConnection.current = true;
          sinceOpen.current = new Set();
          setState((prev) => mergeSnapshot(prev, m.calls, ids, flagVanished));
          return;
        }
        noteServerTimestamp(m.call.updatedAt);
        if (!snapshotOnConnection.current) sinceOpen.current.add(m.call.id);
        const endedAt = Date.now();
        setState((prev) => applyCall(prev, m.call, endedAt));
      },
    };
    return DEMO ? openDemoStream(handlers) : openRealStream(handlers);
  }, []);

  // Re-read the open calls a snapshot left out: each comes back ended (or changed) and applies like an update.
  useEffect(() => {
    if (!state.recheck.length) return;
    const ids = state.recheck;
    setState((prev) => (prev.recheck.length ? { ...prev, recheck: [] } : prev));
    for (const id of ids)
      void getCall(id).then((r) => {
        if (r.ok) setState((prev) => applyCall(prev, r.data));
        else if (r.status === 404)
          setState((prev) => {
            if (!prev.open.has(id)) return prev;
            const open = new Map(prev.open);
            open.delete(id);
            return { ...prev, open };
          });
      });
  }, [state.recheck]);

  // Drop ended calls after their linger, unless kept.
  useEffect(() => {
    const expired = [...state.ended.values()].filter((e) => !e.kept && Date.now() - e.endedAt >= ENDED_LINGER_MS);
    if (!expired.length) return;
    setState((prev) => {
      const ended = new Map(prev.ended);
      for (const e of expired) ended.delete(e.call.id);
      return { ...prev, ended };
    });
  }, [now, state.ended]);

  const keep = useCallback((id: string) => {
    setState((prev) => {
      const e = prev.ended.get(id);
      return e ? { ...prev, ended: new Map(prev.ended).set(id, { ...e, kept: true }) } : prev;
    });
  }, []);
  const dismissEnded = useCallback((id: string) => {
    setState((prev) => {
      if (!prev.ended.has(id)) return prev;
      const ended = new Map(prev.ended);
      ended.delete(id);
      return { ...prev, ended };
    });
  }, []);
  const clearChangedWhileStale = useCallback(() => setState((prev) => ({ ...prev, changed: [] })), []);

  const status: StreamStatus = stale ? 'stale' : connected === 'error' ? 'reconnecting' : connected === 'open' && lastMessageAt !== null ? 'live' : 'connecting';

  const value = useMemo<DeskStream>(() => {
    const calls = [...state.open.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      calls,
      get: (id) => state.open.get(id),
      status,
      stale,
      hasSnapshot: state.hasSnapshot,
      lastMessageAt,
      recentlyEnded: [...state.ended.values()].sort((a, b) => b.endedAt - a.endedAt),
      keep,
      dismissEnded,
      changedWhileStale: state.changed,
      clearChangedWhileStale,
      lastSeen: (id) => state.seen.get(id),
    };
  }, [state, status, stale, lastMessageAt, keep, dismissEnded, clearChangedWhileStale]);

  return <DeskStreamContext.Provider value={value}>{children}</DeskStreamContext.Provider>;
}

export function useDeskStream(): DeskStream {
  const v = useContext(DeskStreamContext);
  if (!v) throw new Error('useDeskStream needs DeskStreamProvider');
  return v;
}

/** One call from the stream, open or recently ended, falling back to the last summary this tab saw. */
export function useStreamCall(id: string | null | undefined): CallSummary | undefined {
  const s = useDeskStream();
  if (!id) return undefined;
  return s.get(id) ?? s.recentlyEnded.find((e) => e.call.id === id)?.call ?? s.lastSeen(id);
}
