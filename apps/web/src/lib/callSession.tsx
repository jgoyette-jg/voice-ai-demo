/**
 * CallSessionProvider: above the router, owns the one call room (useCallRoom) so the call survives
 * navigation and CallDock shows it on every route. It claims, joins, leaves, remembers why the
 * operator left (for wrap-up), and announces new held items assertively from any route.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { type ApiResult, claimCall, hangUpCall, releaseCall } from './api.ts';
import { type CallJoin, type CallRoom, useCallRoom } from './callRoom.ts';
import { heldAnnouncement, isWithOperator, type LeaveCause } from './derive.ts';
import { useOperator } from './operator.tsx';
import { navigate, parseHash } from './router.ts';
import { href, matchRoute } from './routes.ts';
import { useConfig } from './config.tsx';
import { useSettings } from './settings.tsx';
import { readJson, readString, STORAGE_KEYS, writeJson, writeString } from './storage.ts';
import { isOlder, useStreamCall } from './stream.tsx';
import { noteServerDate } from './time.ts';
import type { CallSummary, ClaimConflict, ClaimOk } from './types.ts';
import { useAnnouncer } from '../components/Toasts.tsx';

export const ON_CALL_LOCK_REASON = 'You are on a call. Finish it to change settings.';
const JOINED_KEY = 'desk.joinedCallId';

export interface LastLeave {
  callId: string;
  cause: LeaveCause;
  at: number;
  /** The call as last seen, for the wrap-up counts. */
  call: CallSummary | undefined;
  /** The room's captions and attention at the moment of leaving (session-local, never sent). */
  room: Pick<CallRoom, 'captions' | 'attention' | 'joinedAt' | 'guard'>;
}

export interface CallSession {
  /** The join in use, or null. */
  joined: CallJoin | null;
  isJoined: boolean;
  /** The joined call from the desk stream. */
  call: CallSummary | undefined;
  room: CallRoom;
  /** POST claim; on ok joins the room. Does not navigate: the caller decides. */
  claim(callId: string): Promise<ApiResult<ClaimOk, ClaimConflict>>;
  /** POST release; on ok leaves with cause released_by_me and remembers it (sessionStorage). */
  release(): Promise<ApiResult<{ ok: true }>>;
  /** POST hangup; on ok leaves with cause ended/operator. Every UI path must go through HoldToConfirm. */
  hangUp(): Promise<ApiResult<{ ok: true }>>;
  /** Leave the room without telling the API (the call already ended or went back to the queue). */
  leave(cause: LeaveCause, snapshot?: CallSummary): void;
  lastLeave: LastLeave | null;
  /** A call id this tab was joined to before a reload: the live page offers Rejoin (re-claim). */
  rejoinCandidate: string | null;
  /**
   * Calls this browser returned to the queue. Claiming one again is allowed (the API's claim event id
   * includes the offer round, so a re-claim after a release applies); the desk says it starts a new claim.
   */
  releasedByMe: ReadonlySet<string>;
  /**
   * Models are refusing (out of credits or quota): an interpreter may be in the room and translate
   * nothing, so the caller's own voice plays at full volume whatever the setting. Set by the desk alerts.
   */
  setModelsRefusing(refusing: boolean): void;
}

const CallSessionContext = createContext<CallSession | null>(null);

export function CallSessionProvider({ children }: { children: ReactNode }) {
  const { operatorId } = useOperator();
  const { settings } = useSettings();
  const { config } = useConfig();
  const announce = useAnnouncer();
  const [joined, setJoined] = useState<CallJoin | null>(null);
  const [lastLeave, setLastLeave] = useState<LastLeave | null>(null);
  const [rejoinCandidate, setRejoinCandidate] = useState<string | null>(() => readString(JOINED_KEY, 'session'));
  const [modelsRefusing, setModelsRefusing] = useState(false);
  const [releasedByMe, setReleasedByMe] = useState<Set<string>>(() => new Set(readJson<string[]>(STORAGE_KEYS.releasedByMe, [], 'session')));
  // While joined, the joined call; after leaving, keep following it so wrap-up sees the final state.
  const streamed = useStreamCall(joined?.callId ?? lastLeave?.callId);
  // The claim response's copy of the call: the stream's 'claimed' update can arrive after the HTTP
  // answer, and until it does the stream still shows the call waiting (not ours). Use whichever is newer.
  const [claimedCopy, setClaimedCopy] = useState<CallSummary | null>(null);
  const tracked = newerOf(streamed, claimedCopy && claimedCopy.id === (joined?.callId ?? lastLeave?.callId) ? claimedCopy : undefined);
  const call = joined ? tracked : undefined;
  const room = useCallRoom(joined, {
    bridgeAttempt: call?.bridgeAttempt ?? 0,
    // Off by default; at full volume when nothing is being translated (see setModelsRefusing and callRoom.real.ts).
    originalVolume: modelsRefusing ? 1 : settings.originalVolume,
    micDeviceId: settings.micDeviceId,
    outputDeviceId: settings.outputDeviceId,
    startMuted: settings.pushToTalk,
    recorder: !!config?.recorder,
  });
  const roomRef = useRef(room);
  roomRef.current = room;
  const joinedRef = useRef(joined);
  joinedRef.current = joined;
  // A release or hang-up in flight: the 'left without us' check waits for its answer. State, not a ref,
  // so the check runs again when the request fails (the stream may already say the call is not ours).
  const [leaving, setLeaving] = useState(false);

  const leave = useCallback((cause: LeaveCause, snapshot?: CallSummary) => {
    const j = joinedRef.current;
    if (!j) return;
    const r = roomRef.current;
    setLastLeave({ callId: j.callId, cause, at: Date.now(), call: snapshot, room: { captions: r.captions, attention: r.attention, joinedAt: r.joinedAt, guard: r.guard } });
    setJoined(null);
    writeString(JOINED_KEY, null, 'session');
    setRejoinCandidate(null);
  }, []);

  // Keep the last-seen call on the leave record for wrap-up.
  useEffect(() => {
    if (!joined && tracked && lastLeave && lastLeave.callId === tracked.id && lastLeave.call?.updatedAt !== tracked.updatedAt) setLastLeave({ ...lastLeave, call: tracked });
  }, [joined, tracked, lastLeave]);

  // The call ended or went back to the queue without us: leave, and close into wrap-up if on the call.
  useEffect(() => {
    if (!joined || !call || leaving) return;
    const stillMine = isWithOperator(call.state) && call.operatorId === operatorId;
    if (stillMine) return;
    const cause: LeaveCause = call.state === 'ended' ? { kind: 'ended', reason: call.endReason } : { kind: 'released_by_reconciler' };
    leave(cause, call);
    const here = matchRoute(parseHash(window.location.hash));
    if (here && here.name === 'call.live' && here.params.id === call.id) navigate(href.wrapUp(call.id), { replace: true });
  }, [joined, call, operatorId, leave, leaving]);

  // Announce new held and no-translation items assertively, from any route.
  const announced = useRef(new Set<string>());
  useEffect(() => {
    for (const a of room.attention) {
      if (announced.current.has(a.key)) continue;
      announced.current.add(a.key);
      if (!a.ack) announce(heldAnnouncement(a.speaker, a.held));
    }
  }, [room.attention, announce]);
  useEffect(() => {
    announced.current = new Set();
  }, [joined?.callId]);

  const claim = useCallback(
    async (callId: string) => {
      const r = await claimCall(callId, operatorId);
      noteServerDate(r.serverDate);
      if (r.ok && r.data.status === 'ok') {
        setClaimedCopy(r.data.call);
        setJoined({ callId, url: r.data.url, token: r.data.token });
        writeString(JOINED_KEY, callId, 'session');
        setRejoinCandidate(null);
        setLastLeave(null);
      }
      return r;
    },
    [operatorId],
  );

  const release = useCallback(async () => {
    const j = joined;
    if (!j) return { ok: false as const, status: 0, error: 'You are not on a call.', body: null, missing: false, serverDate: null };
    setLeaving(true);
    const r = await releaseCall(j.callId, operatorId);
    setLeaving(false);
    if (r.ok) {
      setReleasedByMe((prev) => {
        const next = new Set(prev).add(j.callId);
        writeJson(STORAGE_KEYS.releasedByMe, [...next], 'session');
        return next;
      });
      leave({ kind: 'released_by_me' }, call);
    }
    return r;
  }, [joined, operatorId, leave, call]);

  const hangUp = useCallback(async () => {
    const j = joined;
    if (!j) return { ok: false as const, status: 0, error: 'You are not on a call.', body: null, missing: false, serverDate: null };
    setLeaving(true);
    const r = await hangUpCall(j.callId, operatorId);
    setLeaving(false);
    if (r.ok) leave({ kind: 'ended', reason: 'operator' }, call);
    return r;
  }, [joined, operatorId, leave, call]);

  const value = useMemo<CallSession>(
    () => ({ joined, isJoined: joined !== null, call, room, claim, release, hangUp, leave, lastLeave, rejoinCandidate, releasedByMe, setModelsRefusing }),
    [joined, call, room, claim, release, hangUp, leave, lastLeave, rejoinCandidate, releasedByMe],
  );
  return <CallSessionContext.Provider value={value}>{children}</CallSessionContext.Provider>;
}

function newerOf(a: CallSummary | undefined, b: CallSummary | undefined): CallSummary | undefined {
  if (!a) return b;
  if (!b) return a;
  return isOlder(a, b) ? b : a;
}

export function useCallSession(): CallSession {
  const v = useContext(CallSessionContext);
  if (!v) throw new Error('useCallSession needs CallSessionProvider');
  return v;
}

/** Admin writes render disabled while joined, with this reason. Reading stays allowed. */
export function useOnCallLock(): { locked: boolean; reason: string } {
  const { isJoined } = useCallSession();
  return { locked: isJoined, reason: ON_CALL_LOCK_REASON };
}
