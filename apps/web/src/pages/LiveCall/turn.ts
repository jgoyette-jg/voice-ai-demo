/**
 * Whose turn it is, for the bar above the speaking-now slots. Interpretation is consecutive: the
 * caller speaks, the interpreter translates, the translation plays, and only then has the operator
 * heard them. Talking over any of those steps makes the caller's next words collide with the
 * operator's. Everything here is already on the screen: partial captions (someone is speaking), a
 * caption without a translation (translating), and the playback topic (the voice is playing).
 */
import type { Caption, InterimLine } from '../../lib/callRoom.ts';
import type { Speaker } from '../../lib/types.ts';

export type TurnKind =
  | 'caller_speaking'
  | 'translating_caller'
  | 'playing_to_you'
  | 'you_speaking'
  | 'translating_you'
  | 'playing_to_caller'
  | 'your_turn'
  | 'caller_turn'
  | 'listening';

export interface Turn {
  kind: TurnKind;
  /** Who should talk next, if anyone is waiting: 'you' is the operator's cue. */
  next: 'you' | 'caller' | 'wait' | null;
  label: string;
  detail: string;
}

/** A partial caption older than this is a stalled line, not someone still speaking. */
export const INTERIM_FRESH_MS = 2500;
/** A sentence stuck translating this long is shown on its caption, not held over the whole turn. */
export const STUCK_MS = 20_000;

const inFlight = (c: Caption, now: number) => (c.outcome === 'pending' || c.outcome === 'sent' || c.outcome === 'playing') && now - c.receivedAt < STUCK_MS;

export function turnOf(captions: readonly Caption[], interim: Record<Speaker, InterimLine | null>, now: number): Turn {
  const fresh = (s: Speaker) => {
    const l = interim[s];
    return !!l && now - l.at < INTERIM_FRESH_MS;
  };
  const busy = (s: Speaker) => captions.filter((c) => c.speaker === s && inFlight(c, now));

  // The caller first: their words are what the operator is waiting to hear.
  if (fresh('caller')) return { kind: 'caller_speaking', next: 'wait', label: 'Caller is speaking', detail: 'Let them finish; the translation follows.' };
  const caller = busy('caller');
  if (caller.some((c) => c.outcome === 'playing'))
    return { kind: 'playing_to_you', next: 'wait', label: 'Playing the caller to you', detail: 'Your turn when the translation ends.' };
  if (caller.length) return { kind: 'translating_caller', next: 'wait', label: 'Translating the caller', detail: 'The translation plays to you in a moment.' };

  if (fresh('operator')) return { kind: 'you_speaking', next: null, label: 'You are speaking', detail: 'Pause when you are done; the caller hears it translated.' };
  const you = busy('operator');
  if (you.some((c) => c.outcome === 'playing'))
    return { kind: 'playing_to_caller', next: 'wait', label: 'Playing your words to the caller', detail: 'Wait for it to end before you go on.' };
  if (you.length) return { kind: 'translating_you', next: 'wait', label: 'Translating you', detail: 'The caller hears it in a moment.' };

  // Nothing in flight: whoever spoke last is waiting for the other side.
  const last = [...captions].reverse().find((c) => c.source.trim());
  if (!last) return { kind: 'listening', next: null, label: 'Listening', detail: 'Either side can start.' };
  return last.speaker === 'caller'
    ? { kind: 'your_turn', next: 'you', label: 'Your turn', detail: 'The caller has finished and you have heard the translation.' }
    : { kind: 'caller_turn', next: 'caller', label: 'Waiting for the caller', detail: 'They have heard you; give them a moment to answer.' };
}
