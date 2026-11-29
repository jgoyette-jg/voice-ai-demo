import type { CallState } from '@desk/domain';
import { useEffect, useState } from 'react';

export interface Call {
  id: string;
  direction: 'inbound' | 'outbound';
  state: CallState;
  brief: { reason: string; language: string; facts: string[]; openQuestions: string[] } | null;
  operatorId: string | null;
  bridgeAttempt: number;
  endReason: string | null;
  createdAt: string;
  updatedAt: string;
  /** The pack version this call uses, start to finish. */
  pack: { id: string; version: number } | null;
}

export type Claim = { status: 'ok'; call: Call; url: string; token: string } | { status: 'conflict'; call: Call; reason: string };

async function post<T>(path: string, body: object): Promise<{ status: number; json: T }> {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as T };
}

export const claim = async (id: string, operatorId: string): Promise<Claim> => (await post<Claim>(`/api/calls/${id}/claim`, { operatorId })).json;
export const release = (id: string, operatorId: string) => post(`/api/calls/${id}/release`, { operatorId });
export const hangUp = (id: string, operatorId: string) => post(`/api/calls/${id}/hangup`, { operatorId });

/** Open calls, kept current from the API's event stream. Ended calls linger briefly, then drop. */
export function useCalls(): { calls: Call[]; connected: boolean } {
  const [calls, setCalls] = useState(new Map<string, Call>());
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const source = new EventSource('/api/events');
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false); // EventSource reconnects by itself; the snapshot resyncs
    source.addEventListener('snapshot', (e) => {
      setCalls(new Map((JSON.parse(e.data) as Call[]).map((c) => [c.id, c])));
    });
    source.addEventListener('call', (e) => {
      const call = JSON.parse(e.data) as Call;
      setCalls((prev) => new Map(prev).set(call.id, call));
      if (call.state === 'ended') {
        setTimeout(() => setCalls((prev) => {
          const next = new Map(prev);
          if (next.get(call.id)?.state === 'ended') next.delete(call.id);
          return next;
        }), 8000);
      }
    });
    return () => source.close();
  }, []);
  const list = [...calls.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { calls: list, connected };
}
