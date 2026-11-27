/** How workers report to the API. Failures are logged, never fatal: a call must not drop because the API blinked. */
export interface DeskClient {
  /**
   * Outbound: asks for the number to dial. 'taken' means another intake already dialed this attempt;
   * undefined means the API could not be reached. Either way: do not dial.
   */
  claimDial(callId: string): Promise<{ jobId: string; phone: string; language: 'en' | 'es'; label: string; reason: string } | 'taken' | undefined>;
  dialOutcome(callId: string, outcome: string): Promise<void>;
  register(room: string): Promise<{ id: string } | undefined>;
  /** The outcome as the API's state machine saw it; undefined if the API could not be reached. */
  event(callId: string, eventId: string, body: Record<string, unknown>): Promise<EventResult | undefined>;
  toolCall(callId: string, t: { tool: string; argNames: string[]; ok: boolean; reason?: string; durationMs: number }): Promise<void>;
  /** One sentence's stage timings, in milliseconds. */
  stages(callId: string, t: { direction: string }): Promise<void>;
  /**
   * Checks in every `everyMs` until stopped. Calls `onLeave` once if the API says this worker is no
   * longer wanted (replaced, or the call moved on). An unreachable API means stay.
   */
  heartbeat(
    callId: string,
    role: 'interpreter' | 'intake',
    attempt: number,
    onLeave: () => void,
    everyMs?: number,
    onBeat?: (reply: BeatReply) => void,
  ): () => void;
}

export interface EventResult {
  status: 'applied' | 'duplicate' | 'rejected';
  state: string;
  reason?: string;
}
export interface BeatReply {
  stay: boolean;
  state?: string;
  language?: string;
}

/** The API answered and said no, as opposed to not answering. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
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
    if (!res.ok) throw new HttpError(res.status, `${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  return {
    async claimDial(callId) {
      try {
        return await post(`/internal/calls/${callId}/dial`, {});
      } catch (err) {
        if (err instanceof HttpError && err.status === 409) return 'taken';
        console.error('could not claim the dial', err);
        return undefined;
      }
    },
    async dialOutcome(callId, outcome) {
      await post(`/internal/calls/${callId}/outcome`, { outcome }).catch((err: unknown) => console.error('could not report the dial outcome', err));
    },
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
        const result = (await post(`/internal/calls/${callId}/events`, { eventId, ...body })) as EventResult;
        if (result.status === 'rejected') console.warn(`${String(body.type)} refused: ${result.reason}`);
        return result;
      } catch (err) {
        // A 4xx is the API refusing the request (for example an event it does not accept): say so, not "unreachable".
        if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
          console.warn(`${String(body.type)} refused by the API: ${err.message}`);
          return { status: 'rejected', state: 'unknown', reason: `the call system refused it (${err.status})` };
        }
        console.error(`could not report ${String(body.type)}`, err);
        return undefined;
      }
    },
    async stages(callId, t) {
      await post(`/internal/calls/${callId}/stages`, t).catch((err: unknown) => console.error('could not record stage timings', err));
    },
    async toolCall(callId, t) {
      await post(`/internal/calls/${callId}/tool-calls`, t).catch((err: unknown) => console.error('could not audit a tool call', err));
    },
    heartbeat(callId, role, attempt, onLeave, everyMs = 1000, onBeat) {
      let left = false;
      const beat = async () => {
        try {
          const reply = (await post(`/internal/calls/${callId}/heartbeat`, { role, attempt })) as BeatReply;
          onBeat?.(reply);
          const { stay } = reply;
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
