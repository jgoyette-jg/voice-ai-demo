import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { type CallDirection, type CallEventBody, type CallState, isLang, type Lang } from '@desk/domain';
import type { LiveKit } from './livekit.ts';
import { type Action, LIMITS, plan, unanswered } from './reconcile.ts';
import { type Bus, type Liveness, memoryBus, memoryLiveness, type WorkerReport } from './shared.ts';
import type { DialTarget, Outbound } from './outbound.ts';
import { languagesOf } from '@desk/packs';
import { Forbidden } from './access.ts';
import { PackInvalid, PackNotFound, type Packs } from './packs.ts';
import type { Billing } from './billing.ts';
import type { Secrets } from './secrets.ts';
import { type ApplyResult, type CallQuery, type CallRecord, CallNotFound, type OrgScope, type OutboundAttempt, type Store } from './store.ts';

/** What the browser sees of a call. */
/** How a call arrived, for choosing its pack. The dialed number is used for that and never stored. */
export interface CallOrigin {
  /** Our number the caller dialed (inbound). */
  dialed?: string;
  /** The pack an outbound job named. */
  packId?: string;
}

export interface CallSummary {
  id: string;
  /** The org the call belongs to: the live stream sends each browser only its own org's calls. */
  orgId: string | null;
  direction: CallDirection;
  state: CallState;
  brief: CallRecord['brief'];
  operatorId: string | null;
  /** The holder's name, for screens; operatorId stays the key. */
  operatorName: string | null;
  bridgeAttempt: number;
  pendingAttempt: number | null;
  endReason: string | null;
  createdAt: string;
  updatedAt: string;
  /** The pack version this call uses, start to finish. */
  pack: { id: string; version: number } | null;
  /** The highest interpreter attempt ever issued: the reconciler stops replacing at LIMITS.maxAttempts. */
  lastAttempt: number;
  /** When the latest accepted offer was made (the caller started waiting for a person), and how many offers so far. */
  offeredAt: string | null;
  offerRound: number;
  /** For a call an outbound job placed: which job and attempt. Never the phone number. */
  outbound: OutboundAttempt | null;
  /** Ended calls: when, and how long from creation to end. */
  endedAt: string | null;
  durationMs: number | null;
  /** Increases with every accepted event: a newer summary of the same call has a higher version. */
  version: number;
}
export const summarize = (c: CallRecord): CallSummary => ({
  id: c.id,
  orgId: c.orgId,
  direction: c.direction,
  state: c.state,
  brief: c.brief,
  operatorId: c.operatorId,
  operatorName: c.operatorId ? (c.operatorName ?? null) : null,
  bridgeAttempt: c.bridgeAttempt,
  pendingAttempt: c.pendingAttempt,
  endReason: c.endReason,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
  pack: c.pack,
  lastAttempt: c.lastAttempt,
  offeredAt: c.offeredAt?.toISOString() ?? null,
  offerRound: c.offerRound,
  outbound: c.outbound,
  // Nothing changes an ended call, so its last update is when it ended.
  endedAt: c.state === 'ended' ? c.updatedAt.toISOString() : null,
  durationMs: c.state === 'ended' ? Math.max(0, c.updatedAt.getTime() - c.createdAt.getTime()) : null,
  version: c.version,
});

/** A page of call history and where the next page starts (null: this was the last). */
export interface CallPage {
  calls: CallSummary[];
  nextCursor: string | null;
}
const encodeCursor = (c: CallRecord) => Buffer.from(JSON.stringify({ t: c.createdText, id: c.id })).toString('base64url');
export function decodeCursor(cursor: string): { createdText: string; id: string } | undefined {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { t?: unknown; id?: unknown };
    // t is Postgres's own text for created_at, to the microsecond: digits, separators and an offset only.
    if (typeof v.t !== 'string' || typeof v.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(v.id) || !/^\d{4}-\d{2}-\d{2}[ T][\d:.]+([+-]\d{2}(:?\d{2})?)?$/.test(v.t)) return undefined;
    return { createdText: v.t, id: v.id };
  } catch {
    return undefined;
  }
}

/** A worker as operations sees it: its own report when it sends one, its drain, and the calls it interprets. */
export interface WorkerInfo {
  id: string;
  role: string;
  slots: number | null;
  load: number | null;
  /** ISO time the drain began, or null. */
  drainingSince: string | null;
  /** ISO time of the worker's own last report, or null if it never reported (it is known only from heartbeats). */
  reportedAt: string | null;
  calls: Array<{ callId: string; attempt: number; role: 'interpreter' | 'standby' }>;
}

export type ClaimResult =
  | { status: 'ok'; call: CallSummary; url: string; token: string }
  | { status: 'conflict'; call: CallSummary; reason: string };

const WITH_OPERATOR: readonly CallState[] = ['claimed', 'bridging', 'live', 'degraded'];

export class BadCursor extends Error {}

/** The last four digits of a phone number: all a screen may ever show of one. */
export const lastFour = (phone: string): string => phone.replace(/\D/g, '').slice(-4);

export interface TimelineEvent {
  seq: number;
  /** For display and links: built from type and seq. The stored event id is never returned. */
  displayId: string;
  type: string;
  accepted: boolean;
  rejectReason: string | null;
  occurredAt: string;
  recordedAt: string;
  /** The event's own fields, without brief/facts unless asked for, and with phone reduced to phoneLast4. */
  fields: Record<string, unknown>;
  /** The event holds health details (a brief, facts, or a phone number), shown or not. */
  hasDetail: boolean;
}

export interface StageSet {
  stt: number | null;
  commit: number | null;
  llm: number | null;
  tts: number | null;
  queue: number | null;
  total: number | null;
}
export interface StageReport {
  rows: Array<{ direction: string; stage: string; ms: number; recordedAt: string }>;
  medians: Record<string, StageSet>;
  p95: Record<string, StageSet>;
}

export interface CallbackItem {
  seq: number;
  callId: string;
  requestedAt: string;
  when: string;
  language: string | null;
  phoneLast4: string;
  status: 'open' | 'done';
  doneAt: string | null;
}
export interface Probe {
  status: 'up' | 'down';
  ms: number;
}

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
  /** In-person sessions whose tablet is out of the room, and since when. */
  private readonly tabletGone = new Map<string, number>();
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
    /** Orgs, operator accounts and the usage ledger. */
    readonly billing?: Billing,
  ) {}

  /** Whether this API can queue outbound calls at all. */
  get outboundConfigured(): boolean {
    return this.outbound !== undefined;
  }

  /**
   * Pins a call to its pack's active version, once; the record is re-read so the pin goes out with it.
   * The pack: the one an outbound job named, else the one routed to the dialed number, else the desk's.
   */
  private async pinned(call: CallRecord, via: CallOrigin = {}): Promise<CallRecord> {
    if (call.pack || !this.packs) return call;
    const store = this.packs.store;
    const routed = via.dialed ? await store.routeFor(via.dialed).catch(() => undefined) : undefined;
    const id = via.packId ?? routed ?? this.packs.packId;
    await store.pin(call.id, id).catch((err: unknown) => console.error(`call ${call.id}: pinning the pack failed`, err));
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
        const call = await this.register(room, 'outbound', job.packId ? { packId: job.packId } : {});
        await this.outbound.queue.attachCall(job.id, call.id);
        await this.apply(call.id, { type: 'dialing' }, 'dialing');
        await this.billing?.dialed(call.id, new Date(this.now())).catch((err: unknown) => console.error('billing: dial', err));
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
  async queueOutbound(
    c: { label: string; phone: string; language: Lang; usState?: string | null; consent: boolean; doNotCall?: boolean; reason: string; packId?: string | undefined },
    scope: OrgScope = 'all',
  ) {
    if (!this.outbound) throw new Error('outbound calling is not configured');
    // A job may only name a pack that takes calls; none named is the desk's own. Its reason must be one
    // the pack can explain on the phone.
    if (this.packs) {
      if (c.packId) await this.packs.store.assertEnabled(c.packId);
      const packId = c.packId ?? this.packs.packId;
      // An org places calls only for its own packs; another org's pack is "not found", as if absent.
      const orgOfPack = await this.packs.store.orgOf(packId);
      if (scope !== 'all' && orgOfPack !== scope) throw new PackNotFound(packId);
      const pack = await this.packs.store.live(packId); // the version the call will be pinned to
      if (!(c.reason in pack.body.outbound.reasons)) throw new PackInvalid([`reason: ${pack.id} has no outbound reason "${c.reason}"`]);
      const contact = await this.outbound.queue.addContact({ ...c, orgId: orgOfPack });
      return { jobId: await this.outbound.queue.enqueue(contact, c.reason, new Date(this.now()), c.packId ?? null, orgOfPack) };
    }
    const contact = await this.outbound.queue.addContact(c);
    return { jobId: await this.outbound.queue.enqueue(contact, c.reason, new Date(this.now()), c.packId ?? null) };
  }

  async outboundJobs(scope: OrgScope = 'all') {
    return (await this.outbound?.queue.jobs(new Date(this.now()), scope)) ?? [];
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

  async open(scope: OrgScope = 'all'): Promise<CallSummary[]> {
    return (await this.store.open(scope)).map(summarize);
  }

  /** Called by the intake agent when it answers. Idempotent per room. */
  async register(room: string, direction: CallDirection, via: CallOrigin = {}): Promise<CallSummary> {
    const call = summarize(await this.pinned(await this.store.createForRoom(direction, room, new Date(this.now())), via));
    await this.bus.publish(call);
    return call;
  }

  async apply(id: string, body: CallEventBody, eventId: string): Promise<ApplyResult> {
    const result = await this.store.apply(id, body, eventId, new Date(this.now()));
    if (result.status === 'applied') {
      await this.bus.publish(summarize(result.call));
      if (result.usage?.length) await this.billing?.published(result.usage).catch((err: unknown) => console.error('billing: could not announce usage', err));
      // An interpreter that reports itself lost (its job ended unexpectedly) is replaced now, not when the
      // reconciler next sees 5 s without its heartbeat. Unless a standby was promoted in its place.
      const c = result.call;
      if (body.type === 'bridge_lost' && c.state === 'degraded' && c.bridgeAttempt === body.attempt && c.lastAttempt < LIMITS.maxAttempts) {
        console.warn(`call ${c.id}: interpreter ${body.attempt} lost; sending the next`);
        await this.requestInterpreter(c);
      }
      if (result.call.state === 'ended') {
        await this.forget(result.call);
        // An outbound attempt that ended without the intake reporting how (it crashed, the reconciler
        // timed the ring out) still settles, so the job is retried rather than stuck.
        if (result.call.direction === 'outbound') await this.outbound?.queue.settle(result.call.id, 'failed', new Date(this.now()));
      }
    }
    return result;
  }

  async claim(id: string, operatorId: string, scope: OrgScope = 'all'): Promise<ClaimResult> {
    // One claim per operator per offer per interpreter generation: a retry or reload deduplicates, and a
    // claim after this operator released the call is a new event that applies.
    const before = await this.store.getIn(id, scope);
    // With billing on, only an enabled operator account may take a call: its time and its seat are billed.
    if (this.billing) {
      const account = await this.billing.operator(operatorId).catch(() => null);
      if (!account || account.disabledAt) {
        return { status: 'conflict', call: summarize(before), reason: account ? 'this operator account is disabled' : `no operator account "${operatorId}": sign in with an account` };
      }
    }
    const result = await this.apply(id, { type: 'claimed', operatorId }, `claim-${operatorId}-${before.offerRound}-${before.bridgeAttempt}`);
    let call = result.call;
    const mine = call.operatorId === operatorId && WITH_OPERATOR.includes(call.state);
    // A duplicate is only a success when the call is still this operator's: an earlier accepted claim with
    // the same id, since released, must not hand out a token for a call nobody holds.
    if (result.status !== 'applied' && !mine) {
      const reason = result.status === 'rejected' ? result.reason : 'the call is not held by you';
      return { status: 'conflict', call: summarize(call), reason };
    }
    if (result.status === 'applied') {
      call = (await this.requestInterpreter(call)) ?? call;
      // Taking a call makes this operator an active seat for the month (once).
      await this.billing?.activeSeat(operatorId, new Date(this.now()), 'claim').catch((err: unknown) => console.error('billing: seat', err));
    }
    // A repeated claim by the same operator (a retry, a reloaded tab, a tablet coming back) gets a fresh token.
    const tablet = call.direction === 'in_person' ? { tablet: true } : undefined;
    return { status: 'ok', call: summarize(call), url: this.lk.url, token: await this.lk.operatorToken(call.room, operatorId, tablet) };
  }

  /**
   * Opens an in-person session (docs/in-person.md): one tablet between a staff member and a patient in
   * the same room. No intake and no queue: the staff member who opens it holds it from the start, and an
   * interpreter is sent at once in the patient's language, chosen on the tablet. The tablet joins as the
   * operator, so track locks, fencing and the reconciler treat it as the operator's browser.
   */
  async startInPerson(operatorId: string, o: { language: Lang; packId?: string | undefined }, scope: OrgScope = 'all'): Promise<ClaimResult> {
    let packId = o.packId;
    if (this.packs) {
      if (o.packId) await this.packs.store.assertEnabled(o.packId);
      packId = o.packId ?? this.packs.packId;
      // A tablet opens sessions only for its own org's packs; another org's pack is "not found".
      if (scope !== 'all' && (await this.packs.store.orgOf(packId)) !== scope) throw new PackNotFound(packId);
      const { staff, callers } = languagesOf((await this.packs.store.live(packId)).body);
      if (o.language === staff || !callers.includes(o.language)) {
        throw new PackInvalid([`language: ${packId} does not interpret ${o.language} for ${staff}-speaking staff`]);
      }
    }
    if (this.billing) {
      const account = await this.billing.operator(operatorId).catch(() => null);
      if (!account || account.disabledAt) throw new Forbidden(account ? 'this operator account is disabled' : `no operator account "${operatorId}": sign in with an account`);
    }
    const room = `inperson-${randomUUID()}`;
    const created = await this.pinned(await this.store.createForRoom('in_person', room, new Date(this.now())), packId ? { packId } : {});
    // The language goes into the brief: the interpreter is dispatched with it, as with a call's caller.
    const brief = { reason: 'In-person session', language: o.language, facts: [], openQuestions: [], details: [] };
    const started = await this.apply(created.id, { type: 'in_person_started', operatorId, brief }, 'in-person-started');
    if (started.status !== 'applied') return { status: 'conflict', call: summarize(started.call), reason: started.status === 'rejected' ? started.reason : 'already started' };
    const call = (await this.requestInterpreter(started.call)) ?? started.call;
    await this.billing?.activeSeat(operatorId, new Date(this.now()), 'claim').catch((err: unknown) => console.error('billing: seat', err));
    return { status: 'ok', call: summarize(call), url: this.lk.url, token: await this.lk.operatorToken(call.room, operatorId, { tablet: true }) };
  }

  async release(id: string, operatorId: string, scope: OrgScope = 'all'): Promise<ApplyResult> {
    return this.apply(id, { type: 'released', operatorId }, `released-${operatorId}-${(await this.store.getIn(id, scope)).bridgeAttempt}`);
  }

  /**
   * Ends the call. From the desk, `operatorId` says who: the state machine refuses it when another
   * operator holds the call. Whichever hangup applies first ends it; the rest are refused.
   */
  async hangup(id: string, reason: string, operatorId?: string, scope: OrgScope = 'all'): Promise<ApplyResult> {
    await this.store.getIn(id, scope);
    // A desk hangup has its own id per operator: one refused for another's call never stands in for the holder's.
    return this.apply(id, { type: 'hangup', reason, ...(operatorId ? { operatorId } : {}) }, operatorId ? `hangup-${operatorId}` : 'hangup');
  }

  /** Any call, open or ended. Throws CallNotFound. */
  async call(id: string, scope: OrgScope = 'all'): Promise<CallSummary> {
    return summarize(await this.store.getIn(id, scope));
  }

  /** The call history, newest first, a page at a time. */
  async history(q: Omit<CallQuery, 'after'> & { cursor?: string }): Promise<CallPage> {
    const { cursor, ...rest } = q;
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const after = cursor ? decodeCursor(cursor) : undefined;
    if (cursor && !after) throw new BadCursor();
    const rows = await this.store.list({ ...rest, ...(after ? { after } : {}), limit: limit + 1 });
    const page = rows.slice(0, limit);
    return { calls: page.map(summarize), nextCursor: rows.length > limit && page.length ? encodeCursor(page.at(-1)!) : null };
  }

  /**
   * The call's timeline for the audit screen. Never the raw event id (a callback's carries the phone);
   * a callback's phone is cut to its last four digits; the brief and facts (health details) come only
   * with `detail`.
   */
  async events(id: string, detail = false, scope: OrgScope = 'all'): Promise<TimelineEvent[]> {
    await this.store.getIn(id, scope); // 404 for a call that does not exist, or is another org's
    return (await this.store.events(id)).map((e) => {
      const fields: Record<string, unknown> = { ...e.payload };
      let hasDetail = false;
      for (const key of ['brief', 'facts']) {
        if (!(key in fields)) continue;
        hasDetail = true;
        if (!detail) delete fields[key];
      }
      if ('phone' in fields) {
        hasDetail = true;
        fields.phoneLast4 = lastFour(String(fields.phone));
        delete fields.phone;
      }
      return {
        seq: e.seq,
        displayId: `${e.type}-${e.seq}`,
        type: e.type,
        accepted: e.accepted,
        rejectReason: e.rejectReason,
        occurredAt: e.occurredAt.toISOString(),
        recordedAt: e.recordedAt.toISOString(),
        fields,
        hasDetail,
      };
    });
  }

  async toolCalls(id: string, scope: OrgScope = 'all') {
    await this.store.getIn(id, scope);
    return (await this.store.toolCalls(id)).map((t) => ({ ...t, recordedAt: t.recordedAt.toISOString() }));
  }

  /** Stage timings: every row, and per direction the median and 95th percentile of each stage (null: no data). */
  async stages(id: string, scope: OrgScope = 'all'): Promise<StageReport> {
    await this.store.getIn(id, scope);
    const { rows, summary } = await this.store.stages(id);
    const empty = (): StageSet => ({ stt: null, commit: null, llm: null, tts: null, queue: null, total: null });
    const medians: Record<string, StageSet> = { caller: empty(), operator: empty() };
    const p95: Record<string, StageSet> = { caller: empty(), operator: empty() };
    for (const r of summary) {
      if (!(r.stage in empty())) continue;
      (medians[r.direction] ??= empty())[r.stage as keyof StageSet] = Math.round(r.p50);
      (p95[r.direction] ??= empty())[r.stage as keyof StageSet] = Math.round(r.p95);
    }
    return { rows: rows.map((r) => ({ ...r, recordedAt: r.recordedAt.toISOString() })), medians, p95 };
  }

  /** Callback requests for staff. The phone never leaves the API whole: its last four digits only. */
  async callbacks(status?: 'open' | 'done', scope: OrgScope = 'all'): Promise<CallbackItem[]> {
    return (await this.store.callbacks(scope, status)).map((c) => ({
      seq: c.seq,
      callId: c.callId,
      requestedAt: c.requestedAt.toISOString(),
      when: c.when,
      language: c.language,
      phoneLast4: lastFour(c.phone),
      status: c.doneAt ? 'done' : 'open',
      doneAt: c.doneAt?.toISOString() ?? null,
    }));
  }

  /** Null when `seq` is not a callback request. */
  async markCallback(seq: number, status: 'open' | 'done', scope: OrgScope = 'all'): Promise<{ status: 'open' | 'done'; doneAt: string | null } | null> {
    const org = await this.store.callbackOrg(seq);
    if (org === undefined || (scope !== 'all' && org !== scope)) return null;
    const r = await this.store.markCallback(seq, status === 'done');
    return r ? { status, doneAt: r.doneAt?.toISOString() ?? null } : null;
  }

  async outboundJob(jobId: string, scope: OrgScope = 'all') {
    if (!this.outbound) return null;
    const job = await this.outbound.queue.job(jobId, new Date(this.now()), this.outbound.allowlist);
    if (!job || (scope !== 'all' && job.orgId !== scope)) return null;
    const { callIds, ...rest } = job;
    return { ...rest, calls: (await this.store.byIds(callIds)).map(summarize) };
  }

  /** Workers known from their own reports, their heartbeats and their drains. Counts and ids only. */
  async workers(): Promise<WorkerInfo[]> {
    const [reports, beats, drains] = await Promise.all([this.liveness.reports(), this.liveness.beats(), this.liveness.drains()]);
    const byId = new Map<string, WorkerInfo>();
    const of = (id: string, role = 'interpreter'): WorkerInfo => {
      let w = byId.get(id);
      if (!w) byId.set(id, (w = { id, role, slots: null, load: null, drainingSince: null, reportedAt: null, calls: [] }));
      return w;
    };
    for (const r of reports as Array<{ workerId: string } & WorkerReport>) {
      const w = of(r.workerId, r.role);
      w.role = r.role;
      w.slots = r.slots;
      w.load = r.load;
      w.reportedAt = new Date(r.at).toISOString();
    }
    for (const b of beats) {
      if (b.role === 'intake' || !b.stamp.workerId) continue; // intake beats carry no worker id
      of(b.stamp.workerId).calls.push({ callId: b.callId, attempt: b.stamp.attempt, role: b.role });
    }
    for (const d of drains) of(d.workerId).drainingSince = new Date(d.since).toISOString();
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** A worker's own report of its capacity, with its drain poll. */
  reportWorker(workerId: string, r: Omit<WorkerReport, 'at'>): Promise<void> {
    return this.liveness.report(workerId, { ...r, at: this.now() });
  }

  async drainingSince(workerId: string): Promise<number | undefined> {
    return this.liveness.drainingSince(workerId);
  }

  /** Service probes for operations: each up or down, with how long it took. Never a value or a credential. */
  async probe(): Promise<{ postgres: Probe; redis: Probe; livekit: Probe & { rooms?: number } }> {
    const time = async <T>(run: () => Promise<T>): Promise<{ ok: boolean; ms: number; value?: T }> => {
      const t0 = performance.now();
      try {
        const value = await run();
        return { ok: true, ms: Math.round(performance.now() - t0), value };
      } catch {
        return { ok: false, ms: Math.round(performance.now() - t0) };
      }
    };
    const [pg, redis, lk] = await Promise.all([
      time(() => this.store.pool.query('SELECT 1')),
      time(() => this.liveness.ping()),
      time(async () => {
        const rooms = await this.lk.callRooms();
        if (!rooms) throw new Error('LiveKit could not be asked');
        return rooms;
      }),
    ]);
    return {
      postgres: { status: pg.ok ? 'up' : 'down', ms: pg.ms },
      redis: { status: redis.ok ? 'up' : 'down', ms: redis.ms },
      livekit: { status: lk.ok ? 'up' : 'down', ms: lk.ms, ...(lk.value ? { rooms: lk.value.length } : {}) },
    };
  }

  /** Call rooms with a caller that the desk has no call for (the intake never answered). */
  async unansweredRooms(): Promise<number | null> {
    const rooms = await this.lk.callRooms();
    if (!rooms) return null;
    const known = await this.store.knownRooms(rooms.map((r) => r.name));
    return rooms.filter((r) => r.hasCaller && !known.has(r.name)).length;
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
      .dispatchInterpreter(call.room, { callId: call.id, attempt, standby: true, ...(call.brief ? { language: call.brief.language } : {}), ...(call.pack ? { pack: call.pack } : {}), ...(call.direction === 'in_person' ? { inPerson: true } : {}) })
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

  recordTranscriptLine(id: string, line: Parameters<Store['recordTranscriptLine']>[1]): Promise<void> {
    return this.store.recordTranscriptLine(id, line);
  }

  /** What was said on the call: source lines and their translations, as captioned. Every read is logged. */
  async transcript(id: string, scope: OrgScope = 'all', actor = 'internal') {
    await this.store.getIn(id, scope);
    const lines = await this.store.transcript(id);
    await this.store.logTranscriptAccess(id, actor, 'read', lines.length);
    return lines.map((l) => ({ ...l, recordedAt: l.recordedAt.toISOString() }));
  }

  /** Deletes a call's transcript on request (an org admin). The deletion itself is logged. */
  async deleteTranscript(id: string, scope: OrgScope = 'all', actor = 'internal'): Promise<{ deleted: number }> {
    await this.store.getIn(id, scope);
    const deleted = await this.store.deleteTranscript(id);
    await this.store.logTranscriptAccess(id, actor, 'deleted', deleted);
    return { deleted };
  }

  /** Who read, deleted or expired the call's transcript. */
  async transcriptAccess(id: string, scope: OrgScope = 'all') {
    await this.store.getIn(id, scope);
    return (await this.store.transcriptAccess(id)).map((a) => ({ ...a, at: a.at.toISOString() }));
  }

  /** How many days the org keeps an ended call's transcript. */
  retentionDays(orgId: string): Promise<number | undefined> {
    return this.store.transcriptRetentionDays(orgId);
  }

  async setRetentionDays(orgId: string, days: number): Promise<void> {
    await this.store.setTranscriptRetentionDays(orgId, days);
  }

  /** Deletes transcripts past their org's retention; run by the leader about hourly. */
  async expireTranscripts(): Promise<number> {
    const gone = await this.store.expireTranscripts(new Date(this.now()));
    const lines = [...gone.values()].reduce((a, b) => a + b, 0);
    if (gone.size) console.log(`retention: deleted ${lines} transcript lines from ${gone.size} ended calls`);
    return lines;
  }

  recordStages(id: string, direction: string, stages: Record<string, number>): Promise<void> {
    return this.store.recordStages(id, direction, 'cascade', stages);
  }

  async recordToolCall(id: string, t: Parameters<Store['recordToolCall']>[1]): Promise<void> {
    const seq = await this.store.recordToolCall(id, t);
    await this.billing?.toolUsed(id, { tool: t.tool, ok: t.ok, seq }, new Date(this.now())).catch((err: unknown) => console.error('billing: tool', err));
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
      const inPerson = record.direction === 'in_person';
      if (inPerson && seen) {
        if (seen.operatorPresent) this.tabletGone.delete(record.id);
        else if (!this.tabletGone.has(record.id)) this.tabletGone.set(record.id, now);
      }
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
          inPerson,
        },
        {
          roomExists: seen?.exists,
          callerPresent: seen?.callerPresent,
          operatorPresent: seen?.operatorPresent,
          tabletGoneSince: this.tabletGone.get(record.id),
          // Just after a handover the new active attempt's last beat is still filed as a standby's: it counts.
          interpreterBeatAt: beat?.attempt === record.bridgeAttempt ? beat.at : standby?.attempt === record.bridgeAttempt ? standby.at : undefined,
          requestedAt: asked?.attempt === record.bridgeAttempt ? asked.at : undefined,
          intakeBeatAt: intake?.at,
          intakeRequestedAt: this.intakeSent.get(record.id),
          watchingSince: this.watching.get(record.id),
          standbyBeatAt: standby && standby.attempt === record.pendingAttempt ? standby.at : undefined,
          ...(seen ? { interpreters: seen.interpreters } : {}),
          ...(seen?.publishers ? { publishers: seen.publishers } : {}),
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
      } else if (action.kind === 'remove_publisher') {
        console.warn(`call ${call.id.slice(0, 8)}: removing ${action.identity}, who is publishing and may not`);
        await this.lk.removeParticipant(call.room, action.identity).catch((err: unknown) => console.error('removal failed', err));
      } else if (action.kind === 'dispatch_intake') {
        this.intakeSent.set(call.id, this.now());
        console.warn(`call ${call.id}: ${call.state} with no intake; sending one`);
        await this.lk.dispatchIntake(call.room, { callId: call.id, state: call.state, ...(call.pack ? { pack: call.pack } : {}) }).catch((err: unknown) => console.error('intake dispatch failed', err));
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
      const language = isLang(call.brief?.language) ? call.brief.language : undefined;
      // A replacement or a standby for an in-person session listens to the tablet's two mics, not a phone leg.
      const inPerson = call.direction === 'in_person' ? { inPerson: true } : {};
      await this.lk.dispatchInterpreter(call.room, { callId: call.id, attempt, ...(language ? { language } : {}), ...(call.pack ? { pack: call.pack } : {}), ...inPerson });
    } catch (err) {
      // The reconciler sees no heartbeat within its join limit and asks again.
      console.error(`call ${call.id}: dispatching interpreter ${attempt} failed`, err);
    }
  }

  private async forget(call: CallRecord): Promise<void> {
    await this.liveness.forget(call.id);
    this.watching.delete(call.id);
    this.tabletGone.delete(call.id);
    this.intakeSent.delete(call.id);
    await this.lk.deleteRoom(call.room); // only the API deletes rooms
  }
}
