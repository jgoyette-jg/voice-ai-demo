import type { CallEventBody, CallState } from '@desk/domain';

/** What the reconciler needs to know about one open call. */
export interface CallView {
  id: string;
  state: CallState;
  bridgeAttempt: number;
  /** A standby during a planned handover. */
  pendingAttempt?: number | null;
  /** The highest attempt ever issued; new interpreters get the next one. */
  lastAttempt?: number;
  operatorId: string | null;
  createdAt: number;
  updatedAt: number;
  /** An in-person session: one tablet, no phone leg (docs/in-person.md). */
  inPerson?: boolean;
}

/** What the world looks like right now. `undefined` means the observation failed: do nothing. */
export interface Observed {
  roomExists?: boolean;
  callerPresent?: boolean;
  operatorPresent?: boolean;
  /** In person: since when the tablet has been out of the room; absent while it is there. */
  tabletGoneSince?: number | undefined;
  /** Last heartbeat from the interpreter of this attempt, if any. */
  interpreterBeatAt?: number;
  /** When we asked for this attempt's interpreter; unknown after an API restart. */
  requestedAt?: number;
  /** Last heartbeat from an intake on this call, and when one was last sent to it. */
  intakeBeatAt?: number;
  intakeRequestedAt?: number;
  /** When this process started watching the call. Heartbeats are in memory, so silence before it means nothing. */
  watchingSince?: number;
  /** Last heartbeat from the standby of a pending handover. */
  standbyBeatAt?: number;
  /** Interpreters in the room, by the attempt each says it is. */
  interpreters?: Array<{ identity: string; attempt: number }>;
  /** Everyone in the room publishing at least one track, by what LiveKit says they are. */
  publishers?: Array<{ identity: string; kind: 'sip' | 'agent' | 'other' }>;
}

export type Action =
  | { kind: 'apply'; body: CallEventBody; eventId: string }
  | { kind: 'dispatch'; attempt: number }
  /** The caller is with nobody: send the intake to keep them company and resume. */
  | { kind: 'dispatch_intake' }
  /** Fencing by eviction: an interpreter that is neither active nor pending, removed by the server. */
  | { kind: 'evict'; identity: string; attempt: number }
  /** Someone publishing who may not: removed by the server, so nobody hears them. */
  | { kind: 'remove_publisher'; identity: string };

export const LIMITS = {
  /** A room that never appears is a call that never connected. */
  roomGraceMs: 15_000,
  /** Ringing with nobody answering. */
  dialMs: 75_000,
  /** Answered, but still being classified or leaving a voicemail. */
  dialAnsweredMs: 150_000,
  /** The interpreter must be heard from within this long of being asked for. */
  joinMs: 20_000,
  /** A live interpreter missing this many heartbeats is presumed dead. */
  beatMs: 5_000,
  /** An operator may lose their tab this long before the call goes back to the queue. */
  operatorGraceMs: 15_000,
  maxAttempts: 20,
};

/**
 * Decides what to do about one call. Pure: the same call and observations always give the same
 * actions, and applying them goes through the state machine, so a stale or duplicate decision is
 * refused there rather than here. Event ids are deterministic so two reconcilers cannot double-act.
 */
/**
 * An interpreter is entitled to the room only as the active or the pending attempt of a call that has
 * one. Anything else (replaced, handed over, cancelled, a hung process) is removed once it has had a
 * moment to leave by itself.
 */
export function evictions(call: CallView, seen: Observed, now: number, graceMs = 2_000): Action[] {
  if (now - call.updatedAt <= graceMs) return [];
  const bridged = call.state === 'bridging' || call.state === 'live' || call.state === 'degraded';
  return (seen.interpreters ?? [])
    .filter((i) => !bridged || (i.attempt !== call.bridgeAttempt && i.attempt !== call.pendingAttempt))
    .map((i) => ({ kind: 'evict' as const, identity: i.identity, attempt: i.attempt }));
}

/** The operator's identity in a call room: the only token the API mints with a publish right. */
export const OPERATOR_IDENTITY = 'operator';

/**
 * One room per call means publishing is allowed by default, and each publisher locks its own tracks to
 * an audience (docs/decisions.md, 1). Only the phone leg, our agents (intake, interpreter, standby) and
 * the operator may publish; anyone else publishing (a token minted elsewhere, a client that skipped
 * its lock) is removed. Removing again is harmless, so each pass asks until they are gone.
 */
export function strangers(seen: Observed): Action[] {
  return (seen.publishers ?? [])
    .filter((p) => p.kind === 'other' && p.identity !== OPERATOR_IDENTITY)
    .map((p) => ({ kind: 'remove_publisher' as const, identity: p.identity }));
}

export function plan(call: CallView, seen: Observed, now: number, limits = LIMITS): Action[] {
  if (seen.roomExists === undefined) return [];
  return [...evictions(call, seen, now), ...strangers(seen), ...planState(call, seen, now, limits)];
}

function planState(call: CallView, seen: Observed, now: number, limits = LIMITS): Action[] {
  const age = now - call.createdAt;
  const sinceChange = now - call.updatedAt;
  const attempt = call.bridgeAttempt;
  const last = Math.max(call.lastAttempt ?? 0, attempt);
  const apply = (body: CallEventBody, eventId: string): Action => ({ kind: 'apply', body, eventId });
  const nextInterpreter = (): Action[] =>
    last >= limits.maxAttempts
      ? [] // stays degraded: the operator still hears the original; a person must decide
      : [apply({ type: 'bridge_requested', attempt: last + 1 }, `bridge-requested-${last + 1}`), { kind: 'dispatch', attempt: last + 1 }];

  if (seen.roomExists === undefined) return []; // could not look: never act on a failed observation
  if (call.state === 'queued' || call.state === 'dialing') {
    // Ringing, then answering-machine detection: the callee is not there yet, or not talked to yet.
    // Long enough for a ring timeout and a long voicemail greeting; past it, the intake died mid-dial.
    const limit = seen.callerPresent ? limits.dialAnsweredMs : limits.dialMs;
    return age > limit ? [apply({ type: 'hangup', reason: 'dial_timeout' }, 'hangup')] : [];
  }
  if (seen.roomExists === false && age > limits.roomGraceMs) return [apply({ type: 'hangup', reason: 'room_gone' }, 'hangup')];
  if (call.inPerson) {
    // No phone leg: the tablet is both people. It gets the operator's grace for a dropped connection,
    // counted from when it left (a session may have been live for an hour), and staying away ends the
    // session, as there is no line to put back in a queue.
    const goneFor = seen.tabletGoneSince === undefined ? 0 : now - seen.tabletGoneSince;
    if (seen.operatorPresent === false && age > limits.roomGraceMs && goneFor > limits.operatorGraceMs) {
      return [apply({ type: 'hangup', reason: 'tablet_left' }, 'hangup')];
    }
  } else if (seen.roomExists && seen.callerPresent === false && age > limits.roomGraceMs) {
    return [apply({ type: 'hangup', reason: 'caller' }, 'hangup')];
  }

  const withOperator = call.state === 'claimed' || call.state === 'bridging' || call.state === 'live' || call.state === 'degraded';
  if (withOperator && !call.inPerson && seen.operatorPresent === false && sinceChange > limits.operatorGraceMs && call.operatorId) {
    return [apply({ type: 'released', operatorId: call.operatorId }, `released-${call.operatorId}-${attempt}`)];
  }

  const heardFrom = seen.interpreterBeatAt !== undefined;
  // A heartbeat is evidence. Without one, silence only counts from when this process began watching.
  const silentFor = now - (seen.interpreterBeatAt ?? seen.watchingSince ?? -Infinity);
  const askedFor = now - (seen.requestedAt ?? call.updatedAt);

  // A caller with the AI or waiting for a person must hear someone. Covers an intake that crashed,
  // and a call returned to the queue after the intake handed it off.
  if (call.state === 'ai_active' || call.state === 'offered') {
    const intakeSilentFor = now - (seen.intakeBeatAt ?? seen.watchingSince ?? now);
    const askedRecently = seen.intakeRequestedAt !== undefined && now - seen.intakeRequestedAt < limits.joinMs;
    return intakeSilentFor > limits.beatMs && !askedRecently && sinceChange > limits.beatMs ? [{ kind: 'dispatch_intake' }] : [];
  }

  switch (call.state) {
    case 'claimed': // the claim normally asks for an interpreter itself; this covers a crash in between
      return sinceChange > 3_000 ? nextInterpreter() : [];
    case 'bridging':
      return !heardFrom && askedFor > limits.joinMs ? [apply({ type: 'bridge_lost', attempt }, `bridge-lost-${attempt}`)] : [];
    case 'live': {
      if (silentFor > limits.beatMs) return [apply({ type: 'bridge_lost', attempt }, `bridge-lost-${attempt}`)];
      // A standby that never checked in: cancel, so the handover is asked for again with a new attempt.
      const pending = call.pendingAttempt;
      if (pending && seen.standbyBeatAt === undefined && sinceChange > limits.joinMs) {
        return [apply({ type: 'handover_cancelled', attempt: pending }, `handover-cancelled-${pending}`)];
      }
      return [];
    }
    case 'degraded': {
      // Degraded with attempt N means either N was lost, or N was asked for and has not reported.
      const pending = seen.requestedAt !== undefined && !heardFrom && askedFor <= limits.joinMs;
      if (pending) return [];
      if (heardFrom && silentFor <= limits.beatMs) return []; // N is alive; it will report ready
      return nextInterpreter();
    }
    default:
      return [];
  }
}

/** A call room as LiveKit lists it. */
export interface RoomSeen {
  name: string;
  createdAt: number;
  hasCaller: boolean;
  hasAgent: boolean;
}

export const UNANSWERED = { afterMs: 5_000, retryMs: 15_000, maxTries: 3 };

/**
 * Call rooms with a caller, no agent, and no call record: the intake never answered (its dispatch
 * failed, or its process was dead). Without this the API cannot see the call at all, because the
 * intake is what registers it. Returns the rooms to send the intake to again.
 */
export function unanswered(
  rooms: RoomSeen[],
  known: ReadonlySet<string>,
  tries: ReadonlyMap<string, { count: number; at: number }>,
  now: number,
  limits = UNANSWERED,
): string[] {
  return rooms
    .filter((r) => r.name.startsWith('call-') && !known.has(r.name) && r.hasCaller && !r.hasAgent)
    .filter((r) => now - r.createdAt > limits.afterMs)
    .filter((r) => {
      const t = tries.get(r.name);
      return !t || (t.count < limits.maxTries && now - t.at > limits.retryMs);
    })
    .map((r) => r.name);
}
