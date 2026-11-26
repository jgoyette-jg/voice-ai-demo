/** How workers report to the API. Failures are logged, never fatal: a call must not drop because the API blinked. */
export interface DeskClient {
  register(room: string): Promise<{ id: string } | undefined>;
  event(callId: string, eventId: string, body: Record<string, unknown>): Promise<void>;
  /**
   * Checks in every `everyMs` until stopped. Calls `onLeave` once if the API says this worker is no
   * longer wanted (replaced, or the call moved on). An unreachable API means stay.
   */
  heartbeat(callId: string, role: 'interpreter' | 'intake', attempt: number, onLeave: () => void, everyMs?: number): () => void;
}

export function deskClient(base = process.env.API_URL, token = process.env.INTERNAL_TOKEN): DeskClient | undefined {
  if (!base || !token) return undefined;
  const post = async (path: string, body: object): Promise<any> => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  return {
    async register(room) {
      try {
        return await post('/internal/calls', { room, direction: 'inbound' });
      } catch (err) {
        console.error('could not register the call', err);
        return undefined;
      }
    },
    async event(callId, eventId, body) {
      try {
        const result = await post(`/internal/calls/${callId}/events`, { eventId, ...body });
        if (result.status === 'rejected') console.warn(`${body.type} refused: ${result.reason}`);
      } catch (err) {
        console.error(`could not report ${String(body.type)}`, err);
      }
    },
    heartbeat(callId, role, attempt, onLeave, everyMs = 1000) {
      let left = false;
      const beat = async () => {
        try {
          const { stay } = await post(`/internal/calls/${callId}/heartbeat`, { role, attempt });
          if (!stay && !left) {
            left = true;
            clearInterval(timer);
            onLeave();
          }
        } catch {
          // unreachable API: keep working
        }
      };
      const timer = setInterval(() => void beat(), everyMs);
      void beat();
      return () => clearInterval(timer);
    },
  };
}
