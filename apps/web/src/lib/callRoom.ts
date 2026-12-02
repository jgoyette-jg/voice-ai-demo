/**
 * What the live call workspace needs from the call room, independent of where it comes from.
 *
 * Two implementations, chosen once per page load (so hook order never changes):
 *   - lib/callRoom.real.ts  LiveKit. Migrates apps/web/src/useCallRoom.ts: setTrackSubscriptionPermissions
 *                           (false, []) before publish, regrant on every participant/track/attribute/
 *                           reconnect event, double-mount disconnect suppression. TODO(live-call agent).
 *   - lib/callRoom.demo.ts  A scripted timeline for ?demo: a Spanish caller with doses, one held
 *                           sentence, a second voice, a degraded moment. TODO(live-call agent).
 *
 * CallSessionProvider (lib/callSession.tsx) calls useCallRoom once, above the router, so the room
 * survives navigation and CallDock can show it on every route.
 */
import { DEMO } from './demo/mode.ts';
import type { ParsedHeld } from './derive.ts';
import type { GuardReason, SessionMessage, Speaker, StageName } from './types.ts';
import { useRealCallRoom } from './callRoom.real.ts';
import { useDemoCallRoom } from './callRoom.demo.ts';

export interface CallJoin {
  callId: string;
  url: string;
  token: string;
}

export type RoomConnection = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

/** The outcome shown under a caption pair. */
export type CaptionOutcome =
  /** Source arrived, translation not yet. */
  | 'pending'
  /** Translation sent to the interpreter's voice. Say 'Sent to interpreter', never 'Spoken', until playback exists. */
  | 'sent'
  /** The translated voice is playing now (playback topic 'playing'). */
  | 'playing'
  /** Phase 2 playback topic: actually played. */
  | 'played'
  /** Not spoken: the guard found a number, dose or medication changed (HeldCard). */
  | 'held'
  /** Not spoken: the translation service did not answer (NoTranslationBlock). */
  | 'no_translation';

export interface CaptionFlag {
  /** The guard's words, e.g. 'negation may differ' or 'the translation added "twice"'. */
  text: string;
  /** null until the guard topic publishes it: render as 'Already heard: check now'. 'before' is advisory. */
  kind: 'before' | 'after' | 's2s' | null;
  reasons: GuardReason[];
}

export interface Caption {
  /** `${bridgeAttempt at receipt}:${id}`: unique for the whole session, across interpreters. */
  key: string;
  id: number;
  attempt: number;
  speaker: Speaker;
  /** Which voice on the caller's line, by first appearance. A hint, not an identity. */
  voice?: number;
  source: string;
  /** Language of the source text ('es', 'en', 'und'). */
  sourceLanguage: string | null;
  translation?: string;
  translationLanguage?: string | null;
  outcome: CaptionOutcome;
  /** Raw 'Not spoken: …' text when held or no_translation. */
  blockedText?: string;
  /** Parsed from blockedText (or from the guard topic once it exists). */
  held?: ParsedHeld;
  flag?: CaptionFlag;
  /** Browser ms when the first part of this caption arrived. */
  receivedAt: number;
}

export interface InterimLine {
  text: string;
  at: number;
}

export interface GuardCounts {
  voiced: number;
  retried: number;
  held: number;
}

/** One interpreted sentence: ms per stage, each from the end of the speaker's speech. */
export interface SentenceTiming extends Record<StageName, number> {
  direction: Speaker;
  total: number;
  at: number;
}

/** A held or no-translation item. Shares its key with the caption, so acknowledging either clears both. */
export interface AttentionItem {
  key: string;
  captionKey: string;
  kind: 'held' | 'no_translation';
  speaker: Speaker;
  held: ParsedHeld;
  at: number;
  /** Local only (sessionStorage 'desk.ack.v0.<callId>'), labelled 'not recorded on the call'. */
  ack: null | { how: 'read_back' | 'asked_repeat'; at: number };
}

export interface MicState {
  on: boolean;
  permission: 'unknown' | 'granted' | 'denied';
  /** 0..1 input level for the meter; 0 when muted or unknown. */
  level: number;
  /** The browser's chosen input, '' for default. */
  deviceId: string;
  /** The chosen input was unplugged (or its track ended) mid-call and the browser default is in use. */
  fellBack?: boolean;
}

export interface InterpreterPresence {
  /** An interpreter is in the room with a published track. */
  present: boolean;
  /** Its bridge attempt (participant attribute), when known. */
  attempt: number | null;
  /** A standby for a planned handover is in the room too. */
  standbyPresent: boolean;
}

export interface CallRoom {
  /** Null when not joined. */
  callId: string | null;
  connection: RoomConnection;
  /** Browser ms when 'reconnecting' began, for 'Reconnecting 4 s'. */
  reconnectingSince: number | null;
  /** Browser ms of the first successful connect: 'Captions from before 10:42 were not kept' after a reload. */
  joinedAt: number | null;
  error: string | null;
  /** The browser blocked autoplay: show 'Enable audio', focused first. */
  audioBlocked: boolean;
  interpreter: InterpreterPresence;
  callerPresent: boolean;
  mic: MicState;
  /** Phase 2 'session' topic; null shows 'engine not reported'. */
  session: SessionMessage | null;
  /** Full-session retention, in arrival order. */
  captions: Caption[];
  /** One slot per speaker; a final from one speaker clears only that speaker's slot. */
  interim: Record<Speaker, InterimLine | null>;
  /** The most voices heard on the caller's line so far. */
  voices: number;
  guard: Record<Speaker, GuardCounts>;
  timings: SentenceTiming[];
  /** Held and no-translation items, newest first, uncapped. */
  attention: AttentionItem[];
  /** Unacknowledged attention items. */
  unreadHeld: number;
  acknowledge(key: string, how: 'read_back' | 'asked_repeat'): void;
  setMic(on: boolean): Promise<void>;
  startAudio(): Promise<void>;
  /** Re-connect with the same join (after 'Connect error'); the caller re-claims for a fresh token. */
  reconnect(): void;
}

export interface UseCallRoomOptions {
  /** CallSummary.bridgeAttempt, so caption keys carry the interpreter generation at receipt. */
  bridgeAttempt: number;
  /** 0..1, from settings; the caller's original voice under the interpretation. */
  originalVolume: number;
  /** Settings mic and output, '' for default. */
  micDeviceId?: string;
  outputDeviceId?: string;
  /** Push to talk is on: every new connection starts with the mic off, so it opens only while F2 is held. */
  startMuted?: boolean;
  /** The local call recorder may hear the operator's mic (CALL_RECORDER=1). */
  recorder?: boolean;
}

/** The hook both implementations provide. `join` null means not joined: return IDLE_CALL_ROOM-like state. */
export type UseCallRoom = (join: CallJoin | null, options: UseCallRoomOptions) => CallRoom;

const noop = async () => {};
const zero = (): GuardCounts => ({ voiced: 0, retried: 0, held: 0 });

/** The state of a room that is not joined. Implementations start from this. */
export const IDLE_CALL_ROOM: CallRoom = {
  callId: null,
  connection: 'idle',
  reconnectingSince: null,
  joinedAt: null,
  error: null,
  audioBlocked: false,
  interpreter: { present: false, attempt: null, standbyPresent: false },
  callerPresent: false,
  mic: { on: false, permission: 'unknown', level: 0, deviceId: '' },
  session: null,
  captions: [],
  interim: { caller: null, operator: null },
  voices: 1,
  guard: { caller: zero(), operator: zero() },
  timings: [],
  attention: [],
  unreadHeld: 0,
  acknowledge: () => {},
  setMic: noop,
  startAudio: noop,
  reconnect: () => {},
};

/** The implementation for this page load: demo with ?demo, LiveKit otherwise. */
export const useCallRoom: UseCallRoom = DEMO ? useDemoCallRoom : useRealCallRoom;
