import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { CallEventBody, CallState } from '@desk/domain';
import type { LiveKit } from './livekit.ts';
import { type Action, plan, unanswered } from './reconcile.ts';
import { type Bus, type Liveness, memoryBus, memoryLiveness } from './shared.ts';
import type { DialTarget, Outbound } from './outbound.ts';
import { type ApplyResult, type CallRecord, CallNotFound, type Store } from './store.ts';

/** What the browser sees of a call. */
export interface CallSummary {
  id: string;
  direction: 'inbound' | 'outbound';
  state: CallState;
  brief: CallRecord['brief'];
  operatorId: string | null;
  bridgeAttempt: number;
  endReason: string | null;
  createdAt: string;
  updatedAt: string;
}
export const summarize = (c: CallRecord): CallSummary => ({
  id: c.id,
  direction: c.direction,
  state: c.state,
  brief: c.brief,
  operatorId: c.operatorId,
  bridgeAttempt: c.bridgeAttempt,
  endReason: c.endReason,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

export type ClaimResult =
  | { status: 'ok'; call: CallSummary; url: string; token: string }
  | { status: 'conflict'; call: CallSummary; reason: string };

const WITH_OPERATOR: readonly CallState[] = ['claimed', 'bridging', 'live', 'degraded'];

/**
 * The one place that changes calls and talks to LiveKit. Every change goes through the store's
 * state machine; this decides what to ask for and what follows from what was accepted.
 */
export class Desk {
  /** Every call change from any API instance, for this instance's browsers. Fed by the bus. */
  readonly changes = new EventEmitter<{ call: [CallSummary] }>();
  /** Per instance on purpose: silence only counts from when this instance began watching. */
  private readonly watching = new Map<string, number>();
  private readonly intakeTries = new Map<string, { count: number; at: number }>();
  /** When an intake was last sent to a known call. Per instance: only the reconciler sends one. */
  private readonly intakeSent = new Map<string, number>();
  private passes = 0;

  constructor(
    private readonly store: Store,
    private readonly lk: LiveKit,
    private readonly now: () => number = Date.now,
    private readonly liveness: Liveness = memoryLiveness(),
    private readonly bus: Bus<CallSummary> = memoryBus(),
    private readonly outbound?: { queue: Outbound; allowlist: ReadonlySet<string> },
  ) {}

  /**
   * One dialer pass, run by the leader only. Each due job that passes the gate gets a call record and an
   * intake; the intake dials. A job that cannot be dispatched goes straight back to the queue.
   */
  async dialDue(): Promise<{ started: number; refused: number }> {
    if (!this.outbound) return { started: 0, refused: 0 };
    const now = new Date(this.now());
    const { toCall, refused } = await this.outbound.queue.takeDue(now, this.outbound.allowlist);
    for (const r of refused) console.log(`outbound ${r.id.slice(0, 8)} ${r.deferred ? 'deferred' : 'blocked'}: ${r.reason}`);
    for (const job of toCall) {
      // No phone number in the room name: room names reach logs and traces.
      const room = `call-out-${randomUUID().slice(0, 12)}`;
      try {
        const call = await this.register(room, 'outbound');
        await this.outbound.queue.attachCall(job.id, call.id);
        await this.apply(call.id, { type: 'dialing' }, 'dialing');
        await this.lk.dispatchIntake(room, { callId: call.id, outbound: true, language: job.contact.language });
        console.log(`outbound ${job.id.slice(0, 8)}: attempt ${job.attempts}, call ${call.id.slice(0, 8)}`);
      } catch (err) {
        console.error(`outbound ${job.id.slice(0, 8)} could not start`, err);
        await this.outbound.queue.putBack(job.id, 'dispatch_failed', now);
      }
    }
    return { started: toCall.length, refused: refused.length };
  }

  /** Queues a call to a (synthetic) patient. The gate decides later whether and when it is placed. */
  async queueOutbound(c: { label: string; phone: string; language: 'en' | 'es'; usState?: string | null; consent: boolean; doNotCall?: boolean; reason: string }) {
    if (!this.outbound) throw new Error('outbound calling is not configured');
    const contact = await this.outbound.queue.addContact(c);
    return { jobId: await this.outbound.queue.enqueue(contact, c.reason, new Date(this.now())) };
  }

  async outboundJobs() {
    return (await this.outbound?.queue.jobs()) ?? [];
  }

  /** The intake asks for the number to dial. Exactly one intake per attempt gets it. */
  async claimDial(callId: string): Promise<DialTarget | null> {
    return (await this.outbound?.queue.claimDial(callId, new Date(this.now()))) ?? null;
  }

  /** How the dial attempt ended, from the intake. Decides retry or done. */
  async dialOutcome(callId: string, outcome: string): Promise<string> {
    return (await this.outbound?.queue.settle(callId, outcome, new Date(this.now()))) ?? 'unchanged';
  }

  /** Starts receiving call changes from every instance. Returns the unsubscribe. */
  start(): Promise<() => Promise<void>> {
    return this.bus.subscribe((call) => this.changes.emit('call', call));
  }

  async open(): Promise<CallSummary[]> {
    return (await this.store.open()).map(summarize);
  }

  /** Called by the intake agent when it answers. Idempotent per room. */
  async register(room: string, direction: 'inbound' | 'outbound'): Promise<CallSummary> {
    const call = summarize(await this.store.createForRoom(direction, room, new Date(this.now())));
    await this.bus.publish(call);
    return call;
  }

  async apply(id: string, body: CallEventBody, eventId: string): Promise<ApplyResult> {
    const result = await this.store.apply(id, body, eventId, new Date(this.now()));
    if (result.status === 'applied') {
      await this.bus.publish(summarize(result.call));
      if (result.call.state === 'ended') {
        await this.forget(result.call);
        // An outbound attempt that ended without the intake reporting how (it crashed, the reconciler
        // timed the ring out) still settles, so the job is retried rather than stuck.
        if (result.call.direction === 'outbound') await this.outbound?.queue.settle(result.call.id, 'failed', new Date(this.now()));
      }
    }
    return result;
  }

  async claim(id: string, operatorId: string): Promise<ClaimResult> {
    const result = await this.apply(id, { type: 'claimed', operatorId }, `claim-${operatorId}`);
    let call = result.call;
    const mine = call.operatorId === operatorId && WITH_OPERATOR.includes(call.state);
    if (result.status === 'rejected' && !mine) return { status: 'conflict', call: summarize(call), reason: result.reason };
    if (result.status === 'applied') call = (await this.requestInterpreter(call)) ?? call;
    // A repeated claim by the same operator (a retry or a reloaded tab) gets a fresh token.
    return { status: 'ok', call: summarize(call), url: this.lk.url, token: await this.lk.operatorToken(call.room, operatorId) };
  }

  async release(id: string, operatorId: string): Promise<ApplyResult> {
    return this.apply(id, { type: 'released', operatorId }, `released-${operatorId}-${(await this.store.get(id)).bridgeAttempt}`);
  }

  async hangup(id: string, reason: string): Promise<ApplyResult> {
    return this.apply(id, { type: 'hangup', reason }, 'hangup');
  }

  /**
   * A worker checks in. The reply is how a replaced or unwanted worker learns to leave: an
   * interpreter is current only for the attempt the call is on; the intake stays until the call is live.
   */
  async heartbeat(id: string, role: 'interpreter' | 'intake', attempt = 0): Promise<{ stay: boolean; state?: CallState; language?: string }> {
    let call: CallRecord;
    try {
      call = await this.store.get(id);
    } catch (err) {
      if (err instanceof CallNotFound) return { stay: false };
      throw err;
    }
    if (role === 'intake') {
      const stay = call.state !== 'live' && call.state !== 'ended';
      if (stay) await this.liveness.beat(id, 0, this.now(), 'intake');
      return { stay, state: call.state, ...(call.brief ? { language: call.brief.language } : {}) };
    }
    const current = attempt === call.bridgeAttempt && ['bridging', 'live', 'degraded'].includes(call.state);
    if (current) await this.liveness.beat(id, attempt, this.now());
    return { stay: current };
  }

  recordStages(id: string, direction: string, stages: Record<string, number>): Promise<void> {
    return this.store.recordStages(id, direction, 'cascade', stages);
  }

  recordToolCall(id: string, t: Parameters<Store['recordToolCall']>[1]): Promise<void> {
    return this.store.recordToolCall(id, t);
  }

  /** One pass over every open call. Safe to run concurrently with itself and with requests. */
  async reconcile(): Promise<void> {
    if (this.passes++ % 3 === 0) await this.answerUnanswered();
    for (const record of await this.store.open()) {
      const now = this.now();
      if (!this.watching.has(record.id)) this.watching.set(record.id, now);
      const seen = await this.lk.observe(record.room);
      const [beat, asked, intake] = await Promise.all([
        this.liveness.lastBeat(record.id),
        this.liveness.lastRequested(record.id),
        this.liveness.lastBeat(record.id, 'intake'),
      ]);
      const actions = plan(
        {
          id: record.id,
          state: record.state,
          bridgeAttempt: record.bridgeAttempt,
          operatorId: record.operatorId,
          createdAt: record.createdAt.getTime(),
          updatedAt: record.updatedAt.getTime(),
        },
        {
          roomExists: seen?.exists,
          callerPresent: seen?.callerPresent,
          operatorPresent: seen?.operatorPresent,
          interpreterBeatAt: beat?.attempt === record.bridgeAttempt ? beat.at : undefined,
          requestedAt: asked?.attempt === record.bridgeAttempt ? asked.at : undefined,
          intakeBeatAt: intake?.at,
          intakeRequestedAt: this.intakeSent.get(record.id),
          watchingSince: this.watching.get(record.id),
        },
        now,
      );
      await this.run(record, actions);
    }
  }

  /** Sends the intake again to a call room nobody answered. */
  async answerUnanswered(): Promise<void> {
    const rooms = await this.lk.callRooms();
    if (!rooms) return;
    const known = await this.store.knownRooms(rooms.map((r) => r.name));
    for (const room of unanswered(rooms, known, this.intakeTries, this.now())) {
      const tries = (this.intakeTries.get(room)?.count ?? 0) + 1;
      this.intakeTries.set(room, { count: tries, at: this.now() });
      console.warn(`unanswered call room, sending the intake again (try ${tries})`);
      await this.lk.dispatchIntake(room).catch((err: unknown) => console.error('intake dispatch failed', err));
    }
    for (const name of this.intakeTries.keys()) if (!rooms.some((r) => r.name === name)) this.intakeTries.delete(name);
  }

  private async run(record: CallRecord, actions: Action[]): Promise<void> {
    let call = record;
    for (const action of actions) {
      if (action.kind === 'apply') {
        const result = await this.apply(call.id, action.body, action.eventId);
        if (result.status !== 'applied') return; // someone else acted first; the rest no longer follows
        call = result.call;
        if (action.body.type === 'bridge_lost') console.warn(`call ${call.id}: interpreter ${action.body.attempt} lost`);
      } else if (action.kind === 'dispatch_intake') {
        this.intakeSent.set(call.id, this.now());
        console.warn(`call ${call.id}: ${call.state} with no intake; sending one`);
        await this.lk.dispatchIntake(call.room, { callId: call.id }).catch((err: unknown) => console.error('intake dispatch failed', err));
      } else {
        await this.dispatch(call, action.attempt);
      }
    }
  }

  private async requestInterpreter(call: CallRecord): Promise<CallRecord | undefined> {
    const attempt = call.bridgeAttempt + 1;
    const result = await this.apply(call.id, { type: 'bridge_requested', attempt }, `bridge-requested-${attempt}`);
    if (result.status !== 'applied') return undefined;
    await this.dispatch(result.call, attempt);
    return result.call;
  }

  private async dispatch(call: CallRecord, attempt: number): Promise<void> {
    await this.liveness.requested(call.id, attempt, this.now());
    try {
      const language = call.brief?.language === 'en' || call.brief?.language === 'es' ? call.brief.language : undefined;
      await this.lk.dispatchInterpreter(call.room, { callId: call.id, attempt, ...(language ? { language } : {}) });
    } catch (err) {
      // The reconciler sees no heartbeat within its join limit and asks again.
      console.error(`call ${call.id}: dispatching interpreter ${attempt} failed`, err);
    }
  }

  private async forget(call: CallRecord): Promise<void> {
    await this.liveness.forget(call.id);
    this.watching.delete(call.id);
    this.intakeSent.delete(call.id);
    await this.lk.deleteRoom(call.room); // only the API deletes rooms
  }
}
