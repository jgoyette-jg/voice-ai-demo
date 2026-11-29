import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { CallEventBody, CallState } from '@desk/domain';
import type { LiveKit } from './livekit.ts';
import { type Action, LIMITS, plan, unanswered } from './reconcile.ts';
import { type Bus, type Liveness, memoryBus, memoryLiveness } from './shared.ts';
import type { DialTarget, Outbound } from './outbound.ts';
import type { Packs } from './packs.ts';
import type { Secrets } from './secrets.ts';
import { type ApplyResult, type CallRecord, CallNotFound, type Store } from './store.ts';

/** What the browser sees of a call. */
export interface CallSummary {
  id: string;
  direction: 'inbound' | 'outbound';
  state: CallState;
  brief: CallRecord['brief'];
  operatorId: string | null;
  bridgeAttempt: number;
  pendingAttempt: number | null;
  endReason: string | null;
  createdAt: string;
  updatedAt: string;
  /** The pack version this call uses, start to finish. */
  pack: { id: string; version: number } | null;
}
export const summarize = (c: CallRecord): CallSummary => ({
  id: c.id,
  direction: c.direction,
  state: c.state,
  brief: c.brief,
  operatorId: c.operatorId,
  bridgeAttempt: c.bridgeAttempt,
  pendingAttempt: c.pendingAttempt,
  endReason: c.endReason,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
  pack: c.pack,
});

export type ClaimResult =
  | { status: 'ok'; call: CallSummary; url: string; token: string }
  | { status: 'conflict'; call: CallSummary; reason: string };

const WITH_OPERATOR: readonly CallState[] = ['claimed', 'bridging', 'live', 'degraded'];

/**
 * How long a drain stands before calls are handed over: the worker polls its flag every second and
 * then tells LiveKit at once that it is full. A standby dispatched earlier can be offered to the
 * draining worker, which refuses it, and LiveKit was seen not to re-offer it in time.
 */
export const DRAIN_SETTLE_MS = 3_000;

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
    /** Domain packs; calls are pinned to the active version of `packId` when they start. */
    readonly packs?: { store: Packs; packId: string },
    /** Encrypted secrets for pack tools. */
    readonly secrets?: Secrets,
  ) {}

  /** Pins a call to its pack's active version, once; the record is re-read so the pin goes out with it. */
  private async pinned(call: CallRecord): Promise<CallRecord> {
    if (call.pack || !this.packs) return call;
    await this.packs.store.pin(call.id, this.packs.packId).catch((err: unknown) => console.error(`call ${call.id}: pinning the pack failed`, err));
    return this.store.get(call.id);
  }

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
        await this.lk.dispatchIntake(room, { callId: call.id, outbound: true, language: job.contact.language, ...(call.pack ? { pack: call.pack } : {}) });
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
    const call = summarize(await this.pinned(await this.store.createForRoom(direction, room, new Date(this.now()))));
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
  async heartbeat(
    id: string,
    role: 'interpreter' | 'intake',
    attempt = 0,
    workerId?: string,
  ): Promise<{ stay: boolean; state?: CallState; language?: string; active?: boolean; release?: boolean; next?: number }> {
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
    const now = this.now();
    const active = attempt === call.bridgeAttempt && ['bridging', 'live', 'degraded'].includes(call.state);
    const standby = attempt === call.pendingAttempt && call.state === 'live';
    if (active) await this.liveness.beat(id, attempt, now, 'interpreter', workerId);
    if (standby) await this.liveness.beat(id, attempt, now, 'standby', workerId);

    let release = false;
    if (active && call.pendingAttempt !== null) {
      // The standby is up: the active one may leave, at its next pause.
      const s = await this.liveness.lastBeat(id, 'standby');
      release = s?.attempt === call.pendingAttempt && now - s.at < LIMITS.beatMs;
    } else if (active && call.state === 'live' && workerId) {
      // Wait until the worker has had time to tell LiveKit it is full, so the standby lands elsewhere.
      const since = await this.liveness.drainingSince(workerId);
      if (since !== undefined && now - since >= DRAIN_SETTLE_MS) await this.startHandover(call);
    }
    return { stay: active || standby, active, release, state: call.state, ...(release && call.pendingAttempt ? { next: call.pendingAttempt } : {}) };
  }

  /** Make before break: a standby joins first; the active interpreter leaves only once it is up. */
  private async startHandover(call: CallRecord): Promise<void> {
    const attempt = call.lastAttempt + 1;
    const result = await this.apply(call.id, { type: 'handover_requested', attempt }, `handover-requested-${attempt}`);
    if (result.status !== 'applied') return;
    console.log(`call ${call.id.slice(0, 8)}: handing interpreter ${call.bridgeAttempt} over to ${attempt}`);
    await this.liveness.requested(call.id, attempt, this.now());
    await this.lk
      .dispatchInterpreter(call.room, { callId: call.id, attempt, standby: true, ...(call.brief ? { language: call.brief.language } : {}), ...(call.pack ? { pack: call.pack } : {}) })
      .catch((err: unknown) => console.error('standby dispatch failed', err));
  }

  async drainWorker(workerId: string): Promise<void> {
    await this.liveness.drain(workerId, this.now());
    console.log(`worker ${workerId} draining: its interpreters hand over`);
  }
  async isDraining(workerId: string): Promise<boolean> {
    return (await this.liveness.drainingSince(workerId)) !== undefined;
  }
  /** Which worker the active interpreter runs on (for drain tests and operations). */
  async interpreterOf(id: string): Promise<{ attempt: number; workerId?: string } | undefined> {
    const b = await this.liveness.lastBeat(id);
    return b ? { attempt: b.attempt, ...(b.workerId ? { workerId: b.workerId } : {}) } : undefined;
  }
  stashContext(id: string, lines: string[]): Promise<void> {
    return this.liveness.stash(id, lines.slice(-8));
  }
  takeContext(id: string): Promise<string[]> {
    return this.liveness.unstash(id);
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
      const [beat, asked, intake, standby] = await Promise.all([
        this.liveness.lastBeat(record.id),
        this.liveness.lastRequested(record.id),
        this.liveness.lastBeat(record.id, 'intake'),
        this.liveness.lastBeat(record.id, 'standby'),
      ]);
      const actions = plan(
        {
          id: record.id,
          state: record.state,
          bridgeAttempt: record.bridgeAttempt,
          pendingAttempt: record.pendingAttempt,
          lastAttempt: record.lastAttempt,
          operatorId: record.operatorId,
          createdAt: record.createdAt.getTime(),
          updatedAt: record.updatedAt.getTime(),
        },
        {
          roomExists: seen?.exists,
          callerPresent: seen?.callerPresent,
          operatorPresent: seen?.operatorPresent,
          // Just after a handover the new active attempt's last beat is still filed as a standby's: it counts.
          interpreterBeatAt: beat?.attempt === record.bridgeAttempt ? beat.at : standby?.attempt === record.bridgeAttempt ? standby.at : undefined,
          requestedAt: asked?.attempt === record.bridgeAttempt ? asked.at : undefined,
          intakeBeatAt: intake?.at,
          intakeRequestedAt: this.intakeSent.get(record.id),
          watchingSince: this.watching.get(record.id),
          standbyBeatAt: standby && standby.attempt === record.pendingAttempt ? standby.at : undefined,
          ...(seen ? { interpreters: seen.interpreters } : {}),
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
      } else if (action.kind === 'evict') {
        console.warn(`call ${call.id.slice(0, 8)}: evicting stale interpreter (attempt ${action.attempt}; active ${call.bridgeAttempt}, pending ${call.pendingAttempt ?? '-'})`);
        await this.lk.removeParticipant(call.room, action.identity).catch((err: unknown) => console.error('eviction failed', err));
      } else if (action.kind === 'dispatch_intake') {
        this.intakeSent.set(call.id, this.now());
        console.warn(`call ${call.id}: ${call.state} with no intake; sending one`);
        await this.lk.dispatchIntake(call.room, { callId: call.id, ...(call.pack ? { pack: call.pack } : {}) }).catch((err: unknown) => console.error('intake dispatch failed', err));
      } else {
        await this.dispatch(call, action.attempt);
      }
    }
  }

  private async requestInterpreter(call: CallRecord): Promise<CallRecord | undefined> {
    const attempt = call.lastAttempt + 1;
    const result = await this.apply(call.id, { type: 'bridge_requested', attempt }, `bridge-requested-${attempt}`);
    if (result.status !== 'applied') return undefined;
    await this.dispatch(result.call, attempt);
    return result.call;
  }

  private async dispatch(call: CallRecord, attempt: number): Promise<void> {
    await this.liveness.requested(call.id, attempt, this.now());
    try {
      const language = call.brief?.language === 'en' || call.brief?.language === 'es' ? call.brief.language : undefined;
      await this.lk.dispatchInterpreter(call.room, { callId: call.id, attempt, ...(language ? { language } : {}), ...(call.pack ? { pack: call.pack } : {}) });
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
