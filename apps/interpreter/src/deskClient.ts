/** How workers report to the API. Failures are logged, never fatal: a call must not drop because the API blinked. */
import type { Lang } from '@desk/domain';
export interface DeskClient {
  /**
   * Outbound: asks for the number to dial. 'taken' means another intake already dialed this attempt;
   * undefined means the API could not be reached. Either way: do not dial.
   */
  claimDial(callId: string): Promise<{ jobId: string; phone: string; language: Lang; label: string; reason: string } | 'taken' | undefined>;
  dialOutcome(callId: string, outcome: string): Promise<void>;
  /** Registers the call; the answer includes the pack version it is pinned to. */
  /** `dialed`: our number the caller rang, which picks the call's pack. */
  register(room: string, dialed?: string): Promise<{ id: string; pack?: { id: string; version: number } | null } | undefined>;
  /** The outcome as the API's state machine saw it; undefined if the API could not be reached. */
  event(callId: string, eventId: string, body: Record<string, unknown>): Promise<EventResult | undefined>;
  toolCall(callId: string, t: { tool: string; argNames: string[]; ok: boolean; reason?: string; durationMs: number }): Promise<void>;
  /** One sentence's stage timings, in milliseconds. */
  stages(callId: string, t: { direction: string }): Promise<void>;
  /** One finished caption line, kept as the call's transcript. */
  transcript(callId: string, line: { captionId: string; speaker: string; kind: string; language: string; text: string; voice?: number }): Promise<void>;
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
    /** Lets the API hand this call over when the worker drains. */
    workerId?: string,
  ): () => void;
  /**
   * Draining: is this worker being drained? Asked by the worker's own process, every second. With a
   * report, the poll also tells operations the worker's role, call slots and load (no call content).
   */
  workerDraining(workerId: string, report?: { role: string; slots: number; load?: number }): Promise<boolean>;
  drainWorker(workerId: string): Promise<void>;
  /** The outgoing interpreter's last lines, for its replacement; read once. */
  stashContext(callId: string, lines: string[]): Promise<void>;
  takeContext(callId: string): Promise<string[]>;
}

export interface EventResult {
  status: 'applied' | 'duplicate' | 'rejected';
  state: string;
  reason?: string;
}
export interface BeatReply {
  /** Interpreter: this attempt is the one heard (a standby is not). */
  active?: boolean;
  /** Interpreter: a standby is up; leave at the next pause, handing over to attempt `next`. */
  release?: boolean;
  next?: number;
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
    async register(room, dialed) {
      try {
        return await post('/internal/calls', { room, direction: 'inbound', ...(dialed ? { dialed } : {}) });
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
    async transcript(callId, line) {
      await post(`/internal/calls/${callId}/transcript`, line).catch((err: unknown) => console.error('could not keep a transcript line', err instanceof Error ? err.message : 'error'));
    },
    async toolCall(callId, t) {
      await post(`/internal/calls/${callId}/tool-calls`, t).catch((err: unknown) => console.error('could not audit a tool call', err));
    },
    async workerDraining(workerId, report) {
      const query = report
        ? `?${new URLSearchParams({ role: report.role, slots: String(report.slots), ...(report.load !== undefined ? { load: report.load.toFixed(3) } : {}) })}`
        : '';
      const res = await fetch(`${base}/internal/workers/${encodeURIComponent(workerId)}${query}`, { headers: { 'x-internal-token': token }, signal: AbortSignal.timeout(2000) });
      return res.ok ? Boolean(((await res.json()) as { draining?: boolean }).draining) : false;
    },
    async drainWorker(workerId) {
      await post(`/internal/workers/${encodeURIComponent(workerId)}/drain`, {});
    },
    async stashContext(callId, lines) {
      await post(`/internal/calls/${callId}/handover-context`, { lines }).catch(() => {});
    },
    async takeContext(callId) {
      try {
        const res = await fetch(`${base}/internal/calls/${callId}/handover-context`, { headers: { 'x-internal-token': token }, signal: AbortSignal.timeout(2000) });
        return res.ok ? ((await res.json()) as { lines: string[] }).lines : [];
      } catch {
        return [];
      }
    },
    heartbeat(callId, role, attempt, onLeave, everyMs = 1000, onBeat, workerId) {
      let left = false;
      const beat = async () => {
        try {
          const reply = (await post(`/internal/calls/${callId}/heartbeat`, { role, attempt, ...(workerId ? { workerId } : {}) })) as BeatReply;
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
