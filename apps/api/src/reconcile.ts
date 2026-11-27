import type { CallEventBody, CallState } from '@desk/domain';

/** What the reconciler needs to know about one open call. */
export interface CallView {
  id: string;
  state: CallState;
  bridgeAttempt: number;
  operatorId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** What the world looks like right now. `undefined` means the observation failed: do nothing. */
export interface Observed {
  roomExists?: boolean;
  callerPresent?: boolean;
  operatorPresent?: boolean;
  /** Last heartbeat from the interpreter of this attempt, if any. */
  interpreterBeatAt?: number;
  /** When we asked for this attempt's interpreter; unknown after an API restart. */
  requestedAt?: number;
  /** Last heartbeat from an intake on this call, and when one was last sent to it. */
  intakeBeatAt?: number;
  intakeRequestedAt?: number;
  /** When this process started watching the call. Heartbeats are in memory, so silence before it means nothing. */
  watchingSince?: number;
}

export type Action =
  | { kind: 'apply'; body: CallEventBody; eventId: string }
  | { kind: 'dispatch'; attempt: number }
  /** The caller is with nobody: send the intake to keep them company and resume. */
  | { kind: 'dispatch_intake' };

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
  maxAttempts: 5,
};

/**
 * Decides what to do about one call. Pure: the same call and observations always give the same
 * actions, and applying them goes through the state machine, so a stale or duplicate decision is
 * refused there rather than here. Event ids are deterministic so two reconcilers cannot double-act.
 */
export function plan(call: CallView, seen: Observed, now: number, limits = LIMITS): Action[] {
  const age = now - call.createdAt;
  const sinceChange = now - call.updatedAt;
  const attempt = call.bridgeAttempt;
  const apply = (body: CallEventBody, eventId: string): Action => ({ kind: 'apply', body, eventId });
  const nextInterpreter = (): Action[] =>
    attempt >= limits.maxAttempts
      ? [] // stays degraded: the operator still hears the original; a person must decide
      : [apply({ type: 'bridge_requested', attempt: attempt + 1 }, `bridge-requested-${attempt + 1}`), { kind: 'dispatch', attempt: attempt + 1 }];

  if (seen.roomExists === undefined) return []; // could not look: never act on a failed observation
  if (call.state === 'queued' || call.state === 'dialing') {
    // Ringing, then answering-machine detection: the callee is not there yet, or not talked to yet.
    // Long enough for a ring timeout and a long voicemail greeting; past it, the intake died mid-dial.
    const limit = seen.callerPresent ? limits.dialAnsweredMs : limits.dialMs;
    return age > limit ? [apply({ type: 'hangup', reason: 'dial_timeout' }, 'hangup')] : [];
  }
  if (seen.roomExists === false && age > limits.roomGraceMs) return [apply({ type: 'hangup', reason: 'room_gone' }, 'hangup')];
  if (seen.roomExists && seen.callerPresent === false && age > limits.roomGraceMs) {
    return [apply({ type: 'hangup', reason: 'caller' }, 'hangup')];
  }

  const withOperator = call.state === 'claimed' || call.state === 'bridging' || call.state === 'live' || call.state === 'degraded';
  if (withOperator && seen.operatorPresent === false && sinceChange > limits.operatorGraceMs && call.operatorId) {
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
    case 'live':
      return silentFor > limits.beatMs ? [apply({ type: 'bridge_lost', attempt }, `bridge-lost-${attempt}`)] : [];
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
