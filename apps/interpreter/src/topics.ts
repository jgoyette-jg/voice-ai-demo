import type { Finding } from '@desk/domain';

/**
 * What the interpreter tells the operator's browser besides audio, on LiveKit data topics, to the
 * operator identity only. Never stored; no topic carries anything the operator does not already hear
 * or read in captions.
 *
 *   captions  Caption (cascade.ts): source, translation, blocked and flag lines, and interims.
 *   metrics   stage timings and guard counts (unchanged).
 *   session   SessionInfo: which engine and mode this interpreter runs, on join and when the caller's
 *             language is detected.
 *   guard     GuardReport: every guard decision, structured.
 *   playback  Playback: a translated sentence queued, starting to play, and played to its end.
 *
 * And one the other way, from an in-person tablet to the interpreter:
 *
 *   turn      Turn: a push-to-talk button was pressed (its side's turn starts) or let go (it is over).
 */
export const TOPICS = { captions: 'captions', metrics: 'metrics', session: 'session', guard: 'guard', playback: 'playback', turn: 'turn' } as const;

/**
 * In person (docs/in-person.md): the tablet splits its one mic into two tracks and sends sound only on
 * the side whose button is held, so each of the interpreter's two lanes hears one person, as on a call.
 * Both translations play on the tablet. The patient is the caller's lane; the staff member, the operator's.
 */
export const IN_PERSON = { staffMic: 'staff-mic', patientMic: 'patient-mic', toStaff: 'to-staff', toPatient: 'to-patient' } as const;

export interface Turn {
  side: 'staff' | 'patient';
  phase: 'start' | 'end';
}

/** A turn's start or end from the tablet; anything else is ignored. */
export function parseTurn(payload: Uint8Array): Turn | undefined {
  try {
    const m: unknown = JSON.parse(new TextDecoder().decode(payload));
    const { side, phase } = (m ?? {}) as { side?: unknown; phase?: unknown };
    if (side !== 'staff' && side !== 'patient') return undefined;
    return phase === 'start' || phase === 'end' ? { side, phase } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Caption ids are `${attempt}:${n}`: unique across interpreters, so a replacement's sentence 1 never
 * merges with the one it replaced. `${attempt}:0` is the live interim line.
 */
export const captionId = (attempt: number, n: number): string => `${attempt}:${n}`;

export interface SessionInfo {
  engine: 'cascade' | 's2s';
  /** translating; passthrough (an English call: no interpreter in the path); tone (a test). */
  mode: 'translating' | 'passthrough' | 'tone';
  attempt: number;
  /** The caller's language as far as this interpreter knows; null until detected. */
  callerLanguage: string | null;
  /** Sentences with numbers or medications are checked before they are spoken (cascade only). */
  guard: boolean;
  /** The caller's line labels voices (a hint, not people). */
  diarize: boolean;
  /** An in-person tablet session with push-to-talk, not a phone call. */
  inPerson: boolean;
}

export interface GuardReason {
  kind: Finding['kind'];
  heard: string[];
  translated: string[];
}

export interface GuardReport {
  captionId: string;
  attempt: number;
  direction: 'caller' | 'operator';
  /**
   * voiced: spoken (perhaps with an advisory reason); retried: spoken after one constrained retry;
   * held: not spoken, critical details changed; empty: no translation came back, nothing spoken.
   */
  outcome: 'voiced' | 'retried' | 'held' | 'empty';
  /** before: checked before speaking; after: checked once spoken; s2s: speech-to-speech, after the fact; null: no check ran. */
  kind: 'before' | 'after' | 's2s' | null;
  reasons: GuardReason[];
}

export interface Playback {
  captionId: string;
  phase: 'queued' | 'playing' | 'played';
}

export const reasonsOf = (found: Finding[]): GuardReason[] => found.map(({ kind, heard, translated }) => ({ kind, heard, translated }));

export function sessionInfo(s: { engine: 'cascade' | 's2s'; testing: boolean; translating: boolean; attempt: number; callerLanguage: string | undefined; inPerson?: boolean }): SessionInfo {
  const mode = s.testing ? 'tone' : s.translating ? 'translating' : 'passthrough';
  const checks = mode === 'translating' && s.engine === 'cascade';
  // One person per button: there is no speakerphone to label voices on.
  const inPerson = s.inPerson === true;
  return { engine: s.engine, mode, attempt: s.attempt, callerLanguage: s.callerLanguage ?? null, guard: checks, diarize: checks && !inPerson, inPerson };
}
