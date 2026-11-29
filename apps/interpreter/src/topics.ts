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
 */
export const TOPICS = { captions: 'captions', metrics: 'metrics', session: 'session', guard: 'guard', playback: 'playback' } as const;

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

export function sessionInfo(s: { engine: 'cascade' | 's2s'; testing: boolean; translating: boolean; attempt: number; callerLanguage: string | undefined }): SessionInfo {
  const mode = s.testing ? 'tone' : s.translating ? 'translating' : 'passthrough';
  const checks = mode === 'translating' && s.engine === 'cascade';
  return { engine: s.engine, mode, attempt: s.attempt, callerLanguage: s.callerLanguage ?? null, guard: checks, diarize: checks };
}
