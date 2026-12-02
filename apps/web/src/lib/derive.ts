/**
 * Pure derivations and all state copy (docs/ui-spec.json components 'derive.ts'). Components render
 * words from here, never their own, so every screen says the same thing for the same state.
 * No React, no clock, no I/O: tested in derive.test.ts.
 */
import { isLang, type Lang, languageName } from '@desk/domain';
import type { CallState, GuardReasonKind, OutboundJob, OutboundStatusCode, Speaker } from './types.ts';

/** The reconciler's replacement limit (apps/api/src/reconcile.ts LIMITS.maxAttempts). */
export const MAX_BRIDGE_ATTEMPTS = 20;
/** The reconciler's grace before a missing operator's call returns to the queue (operatorGraceMs). */
export const OPERATOR_GRACE_MS = 15_000;
export const WITH_OPERATOR: readonly CallState[] = ['claimed', 'bridging', 'live', 'degraded'];

// ---- Call states ----

/** The badge states: the nine call states plus three display-only ones. */
export type BadgeState = CallState | 'ending' | 'recovery_stopped' | 'out_of_date' | 'held_by_other';

export const STATE_WORDS: Record<BadgeState, string> = {
  queued: 'Queued',
  dialing: 'Dialing',
  ai_active: 'With AI',
  offered: 'Waiting for a person',
  claimed: 'Claimed',
  bridging: 'Connecting interpreter',
  live: 'Live',
  degraded: 'Interpreter lost',
  ended: 'Ended',
  ending: 'Ending…',
  recovery_stopped: 'Recovery stopped',
  out_of_date: 'State may be out of date',
  held_by_other: 'With another operator',
};

export const stateWords = (s: BadgeState) => STATE_WORDS[s];

/** Recovery stopped needs lastAttempt (Phase 2); without it, never claimed. */
export const recoveryStopped = (state: CallState, lastAttempt: number | undefined) =>
  state === 'degraded' && lastAttempt !== undefined && lastAttempt >= MAX_BRIDGE_ATTEMPTS;

export const isWithOperator = (state: CallState) => WITH_OPERATOR.includes(state);

// ---- End reasons ----

const END_REASON_WORDS: Record<string, string> = {
  caller: 'Caller hung up',
  operator: 'Ended from the desk',
  agent_ended: 'The AI ended the call',
  voicemail_left: 'Voicemail left',
  dial_timeout: 'Dial timed out',
  room_gone: 'Room closed',
  no_answer: 'No answer',
  busy: 'Line busy',
  failed: 'Call failed',
  unavailable: 'Number unavailable',
  ivr: 'Reached a phone menu',
  refused: 'Call refused',
  uncertain: 'A person answered: identity not confirmed',
  human: 'A person answered: identity not confirmed',
  unknown: 'Ended (reason not recorded)',
};

export function endReasonWords(reason: string | null | undefined): string {
  if (!reason) return 'Ended (reason not recorded)';
  return END_REASON_WORDS[reason] ?? `Ended: ${reason.replace(/_/g, ' ')}`;
}

/** History wording for operator ends: who is not recorded. */
export const endReasonHistoryWords = (reason: string | null | undefined) =>
  reason === 'operator' ? 'Ended from the desk (who is not recorded)' : endReasonWords(reason);

/** How the operator left a call, for wrap-up. 'released' cases come from the client, not the API. */
export type LeaveCause = { kind: 'ended'; reason: string | null } | { kind: 'released_by_me' } | { kind: 'released_by_reconciler' };

export function wrapUpHeadline(cause: LeaveCause): string {
  if (cause.kind === 'released_by_me') return 'Returned to queue by you';
  if (cause.kind === 'released_by_reconciler') return 'Returned to queue: you were away for 15 s';
  switch (cause.reason) {
    case 'caller':
      return 'Call ended: the caller hung up';
    case 'operator':
      return 'Call ended from the desk';
    case 'agent_ended':
      return 'The AI ended the call';
    case 'voicemail_left':
      return 'Voicemail left';
    case 'room_gone':
      return 'Room closed';
    default:
      return `Call ended: ${endReasonWords(cause.reason).toLowerCase()}`;
  }
}

// ---- Languages ----

/** A language the desk supports (packages/domain/src/languages.ts). */
export type KnownLanguage = Lang;
export const knownLanguage = (code: string | null | undefined): KnownLanguage | null => {
  const base = (code ?? '').toLowerCase().split('-')[0];
  return isLang(base) ? base : null;
};

/**
 * The staff's language. Every pack today has English staff; a call's own pack says otherwise
 * (languagesOf), and callers of these helpers pass it when they know it.
 */
export const STAFF: KnownLanguage = 'en';

/** 'Spanish', 'English', or 'Language unknown' for 'und' and anything else. */
export function languageLabel(code: string | null | undefined): string {
  const k = knownLanguage(code);
  return k ? languageName(k) : 'Language unknown';
}

/** 'ES', 'EN', or 'Language unknown'. */
export function languageShort(code: string | null | undefined): string {
  const k = knownLanguage(code);
  return k ? k.toUpperCase() : 'Language unknown';
}

/** The long LanguageChip form: what the interpreter will do. */
export function languageSentence(code: string | null | undefined, staff: KnownLanguage = STAFF): string {
  const k = knownLanguage(code);
  if (!k) return 'Language unknown: the interpreter will try to detect it';
  if (k === staff) return `${languageName(k)}: no interpretation, you talk to the caller directly`;
  return `${languageName(k)}: the interpreter translates to ${languageName(staff)}`;
}

/** 'Spanish to English' for the call header. */
export function languagePair(callerLanguage: string | null | undefined, staff: KnownLanguage = STAFF): string {
  const k = knownLanguage(callerLanguage);
  if (!k) return 'Language unknown';
  return k === staff ? languageName(k) : `${languageName(k)} to ${languageName(staff)}`;
}

/** 'ES to EN' for the dock. */
export function languagePairShort(callerLanguage: string | null | undefined, staff: KnownLanguage = STAFF): string {
  const k = knownLanguage(callerLanguage);
  if (!k) return 'Language unknown';
  return k === staff ? k.toUpperCase() : `${k.toUpperCase()} to ${staff.toUpperCase()}`;
}

/** 'Caller to you (ES to EN)' / 'You to caller (EN to ES)'. */
export function directionLabel(direction: Speaker, callerLanguage: string | null | undefined = 'es'): string {
  const c = (knownLanguage(callerLanguage) ?? 'es').toUpperCase();
  return direction === 'caller' ? `Caller to you (${c} to EN)` : `You to caller (EN to ${c})`;
}

/** 'Caller', 'Caller · voice 2' (only once more than one voice was heard), 'You'. Never 'patient'. */
export function speakerLabel(speaker: Speaker, voice?: number, voices = 1): string {
  if (speaker === 'operator') return 'You';
  return voices > 1 && voice ? `Caller · voice ${voice}` : 'Caller';
}

export const VOICES_HINT = 'Voice numbers are hints, not people.';

export function voicesSummary(voices: number): string {
  return voices > 1 ? `${voices} voices: confirm who is speaking.` : 'One voice on the caller’s line';
}

// ---- Audibility (what each side hears) ----

export type InterpreterMode = 'translating' | 'passthrough' | 'tone' | null;
export type AudibilityState = CallState | 'joining';

export interface Audibility {
  /** The AudibilityLine sentence. */
  sentence: string;
  /** Who would hear the operator's mic if it is on. */
  micAudience: 'interpreter' | 'caller_direct' | 'nobody';
  /** 'Caller hears: …' for the audio path summary. */
  callerHears: string;
  /** 'You hear: …' */
  youHear: string;
}

export function deriveAudibility(state: AudibilityState, interpreterPresent: boolean, mode: InterpreterMode = null, opts: { callerLanguage?: string | null; originalVolume?: number } = {}): Audibility {
  const lang = languageLabel(opts.callerLanguage ?? 'es');
  const vol = Math.round((opts.originalVolume ?? 0.3) * 100);
  const nobody = (sentence: string, callerHears: string, youHear = 'You hear: the caller’s own voice.'): Audibility => ({ sentence, micAudience: 'nobody', callerHears, youHear });
  switch (state) {
    case 'joining':
      return nobody('Nobody can hear you yet.', 'Caller hears: the AI.', 'You hear: nothing yet.');
    case 'claimed':
      return nobody('The caller still hears the AI. They cannot hear you yet.', 'Caller hears: the AI.');
    case 'bridging':
      return nobody('The caller hears the connecting message. They cannot hear you yet.', 'Caller hears: the connecting message.');
    case 'degraded':
      return nobody('The caller cannot hear you: the interpreter was lost.', 'Caller hears: nothing from you (no interpreter).', 'You hear: the caller’s own voice at full volume, untranslated.');
    case 'live':
      if (!interpreterPresent) return nobody('The caller cannot hear you: the interpreter is not in the room.', 'Caller hears: nothing from you (no interpreter).');
      if (mode === 'passthrough')
        return { sentence: 'English call: the caller hears you without interpretation.', micAudience: 'caller_direct', callerHears: 'Caller hears: you, untranslated.', youHear: 'You hear: the caller directly.' };
      return {
        sentence: lang === 'Language unknown' ? 'The caller hears you through the interpreter.' : `The caller hears you in ${lang} through the interpreter.`,
        micAudience: 'interpreter',
        callerHears: 'Caller hears: the interpreter.',
        youHear: vol > 0 ? `You hear: the interpretation, with the caller’s own voice under it (${vol}%).` : 'You hear: the interpretation only.',
      };
    case 'ended':
      return nobody('The call has ended. Nobody can hear you.', 'Caller hears: nothing (call ended).', 'You hear: nothing.');
    default:
      return nobody('You are not on this call. Nobody can hear you.', 'Caller hears: the AI.', 'You hear: nothing.');
  }
}

/** MicButton labels: 'Mic on: the interpreter hears you' / 'Mic on: nobody hears you' / 'Muted'. */
export function micLabel(micOn: boolean, audience: Audibility['micAudience']): string {
  if (!micOn) return 'Muted';
  if (audience === 'interpreter') return 'Mic on: the interpreter hears you';
  if (audience === 'caller_direct') return 'Mic on: the caller hears you';
  return 'Mic on: nobody hears you';
}

// ---- Bands (one primary, the rest as chips) ----

export type BandKind =
  | 'recovery_stopped'
  | 'degraded'
  | 'room_disconnected'
  | 'audio_blocked'
  | 'mic_denied'
  | 'another_voice'
  | 'handover'
  | 's2s'
  | 'passthrough'
  | 'claimed'
  | 'bridging';

export interface Band {
  kind: BandKind;
  /** Color family: alarm-band, voice, handover, held (s2s), neutral. */
  tone: 'alarm' | 'voice' | 'handover' | 'held' | 'neutral';
  title: string;
  /** Second line (bold for recovery stopped). */
  detail?: string;
  /** Short form for the secondary chip row. */
  chip: string;
}

export interface BandInput {
  state: CallState;
  connection: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  audioBlocked: boolean;
  micDenied?: boolean;
  voices: number;
  bridgeAttempt: number;
  pendingAttempt: number | null;
  mode?: InterpreterMode;
  engine?: 'cascade' | 's2s' | null;
  /** Phase 2; undefined hides 'attempt N of 20' and recovery stopped. */
  lastAttempt?: number;
}

const BAND_ORDER: BandKind[] = ['recovery_stopped', 'degraded', 'room_disconnected', 'audio_blocked', 'mic_denied', 'another_voice', 'handover', 's2s', 'passthrough', 'claimed', 'bridging'];

export function deriveBand(i: BandInput): { primary: Band | null; secondary: Band[] } {
  const bands: Band[] = [];
  const attemptOf = i.lastAttempt !== undefined ? ` · attempt ${i.lastAttempt} of ${MAX_BRIDGE_ATTEMPTS}` : '';
  if (recoveryStopped(i.state, i.lastAttempt))
    bands.push({ kind: 'recovery_stopped', tone: 'alarm', title: `Interpreter lost${attemptOf}`, detail: 'Automatic replacement has stopped. You decide.', chip: 'Recovery stopped' });
  else if (i.state === 'degraded')
    bands.push({
      kind: 'degraded',
      tone: 'alarm',
      title: 'Interpreter lost. The caller cannot hear you. You are hearing their original voice, untranslated.',
      detail: `Replacement interpreter #${i.bridgeAttempt} requested${attemptOf}.`,
      chip: 'Interpreter lost',
    });
  if (i.connection === 'disconnected')
    bands.push({ kind: 'room_disconnected', tone: 'alarm', title: 'You left the call room. The call returns to the queue unless you rejoin.', chip: 'Room disconnected' });
  if (i.audioBlocked) bands.push({ kind: 'audio_blocked', tone: 'neutral', title: 'The browser blocked call audio. Enable audio to hear the call.', chip: 'Audio blocked' });
  if (i.micDenied) bands.push({ kind: 'mic_denied', tone: 'neutral', title: 'The browser has no permission to use your microphone. Allow it in the address bar, then rejoin.', chip: 'Mic blocked' });
  if (i.voices > 1)
    bands.push({
      kind: 'another_voice',
      tone: 'voice',
      title: 'Another voice is on the caller’s line. Confirm who is speaking, and read doses back before acting on them.',
      detail: VOICES_HINT,
      chip: 'Another voice',
    });
  if (i.pendingAttempt !== null && i.state === 'live')
    bands.push({ kind: 'handover', tone: 'handover', title: `Switching interpreter #${i.bridgeAttempt} to #${i.pendingAttempt} at the next pause (up to 8 s)`, chip: `#${i.bridgeAttempt} to #${i.pendingAttempt}` });
  if (i.engine === 's2s') bands.push({ kind: 's2s', tone: 'held', title: 'Speech-to-speech: not checked before speaking. Every flag means the caller already heard it.', chip: 'Speech-to-speech' });
  if (i.mode === 'passthrough') bands.push({ kind: 'passthrough', tone: 'neutral', title: 'English call: you talk to the caller directly. No captions or dose checks.', chip: 'English call' });
  if (i.state === 'claimed') bands.push({ kind: 'claimed', tone: 'neutral', title: 'Waiting for the interpreter', chip: 'Waiting for the interpreter' });
  if (i.state === 'bridging') bands.push({ kind: 'bridging', tone: 'neutral', title: `Connecting interpreter #${Math.max(1, i.bridgeAttempt)}`, chip: 'Connecting interpreter' });
  bands.sort((a, b) => BAND_ORDER.indexOf(a.kind) - BAND_ORDER.indexOf(b.kind));
  return { primary: bands[0] ?? null, secondary: bands.slice(1) };
}

// ---- Held and flagged captions ----

export interface HeldReason {
  kind: GuardReasonKind | 'service' | 'other';
  heard: string[];
  translated: string[];
  /** The reason as the guard wrote it. */
  text: string;
}
export interface ParsedHeld {
  kind: 'dose' | 'service';
  reasons: HeldReason[];
  /** 'Heard 15 mg', joined across reasons; undefined when the text gave no values. */
  heard?: string;
  translated?: string;
}

/** `<kind>: heard [..], translated [..]`; a kind may be a pack's own name, with spaces ('claim number'). */
const REASON = /([a-z][a-z ]{0,39}): heard \[([^\]]*)\], translated \[([^\]]*)\]/g;
const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

/**
 * Fallback until the 'guard' data topic exists: parses the interpreter's 'Not spoken: …' caption
 * (apps/interpreter/src/cascade.ts, packages/domain/src/entities.ts compare()).
 */
export function parseHeld(text: string): ParsedHeld {
  if (/no translation came back/i.test(text)) return { kind: 'service', reasons: [{ kind: 'service', heard: [], translated: [], text: 'no translation came back' }] };
  const reasons: HeldReason[] = [];
  for (const m of text.matchAll(REASON)) reasons.push({ kind: m[1] as GuardReasonKind, heard: list(m[2] ?? ''), translated: list(m[3] ?? ''), text: m[0] });
  if (!reasons.length) {
    const body = text.replace(/^Not spoken:\s*/i, '').replace(/\.\s*Ask them to repeat.*$/i, '').trim();
    reasons.push({ kind: /negation/i.test(body) ? 'negation' : 'other', heard: [], translated: [], text: body || text });
  }
  const join = (pick: (r: HeldReason) => string[]) => {
    const parts = reasons.flatMap(pick);
    return parts.length ? parts.join(' ') : undefined;
  };
  const heard = join((r) => r.heard);
  const translated = join((r) => r.translated);
  return { kind: 'dose', reasons, ...(heard !== undefined ? { heard } : {}), ...(translated !== undefined ? { translated } : {}) };
}

const KNOWN_REASONS: Record<string, string> = {
  numbers: 'Numbers differ',
  units: 'Units differ',
  negation: 'Negation may differ',
  // The transcript stopped mid-number ("1970 y"): heard and translated agree, and both may be wrong.
  'incomplete number': 'Number may be cut off',
  service: 'No translation',
  other: 'Check',
};
/** A held reason in words. Kinds other than these come from the call's pack: 'medication', 'claim number'. */
export const reasonWords = (kind: HeldReason['kind']): string => KNOWN_REASONS[kind] ?? `${kind[0]?.toUpperCase() ?? ''}${kind.slice(1)} differs`;

/** The direction sentence on a held card (copyGuidelines 3). */
export function heldDirectionSentence(speaker: Speaker, callerLanguage: string | null | undefined = 'es'): string {
  if (speaker === 'operator') return 'The caller heard nothing for this. Say it again.';
  const lang = knownLanguage(callerLanguage) === STAFF ? languageName(STAFF) : languageLabel(callerLanguage) === 'Language unknown' ? 'original language' : languageLabel(callerLanguage);
  return `You heard no translation for this. You heard only the original ${lang}.`;
}

export const NO_TRANSLATION_SENTENCE = 'Translation service did not answer: not spoken. Ask them to repeat it.';
export const ALREADY_HEARD_TITLE = 'Already heard: check now';
export const ADVISORY_TITLE = 'Checked before speaking';
export const DOSE_CHECK_DISCLAIMER = 'The check compares the transcript with the translation. It cannot catch a misheard number.';
export const READ_BACK_FOOTER = 'Confirm doses and medications by reading them back.';
export const ACK_NOTE = 'Kept in this browser only; not recorded on the call';
export const AI_SUMMARY_LABEL = 'AI summary (not verified)';
export const SENT_TO_INTERPRETER = 'Sent to interpreter';

/** The assertive announcement for a held item, e.g. 'Not spoken, caller sentence: numbers differ, 850 versus 500.' */
export function heldAnnouncement(speaker: Speaker, held: ParsedHeld): string {
  const who = speaker === 'operator' ? 'your sentence to the caller' : 'caller sentence';
  if (held.kind === 'service') return `Not spoken, ${who}: no translation came back.`;
  const first = held.reasons[0];
  const what = first ? reasonWords(first.kind).toLowerCase() : 'check';
  const values = held.heard && held.translated ? `, ${held.heard} versus ${held.translated}` : '';
  return `Not spoken, ${who}: ${what}${values}.`;
}

// ---- Outbound ----

export type OutboundStatusKind = 'Due' | 'Deferred' | 'Retry' | 'DispatchRetrying' | 'Calling' | 'Done' | 'Failed' | 'Blocked';

export interface OutboundStatus {
  kind: OutboundStatusKind;
  code: OutboundStatusCode;
  /** Badge word: 'Retry scheduled', 'Blocked: never dialed'. */
  label: string;
  /** Last outcome in words, or null. */
  outcome: string | null;
  tone: 'neutral' | 'check' | 'live' | 'blocked' | 'accent';
}

/** Dial outcomes and gate reasons in words (S10). */
export function outcomeWords(outcome: string | null | undefined): string | null {
  if (!outcome) return null;
  if (outcome === 'human' || outcome === 'uncertain') return 'A person answered: identity not confirmed';
  if (outcome === 'voicemail' || outcome === 'voicemail_left') return 'Voicemail left: clinic name and call-back hours only';
  if (outcome === 'no_answer') return 'No answer';
  if (outcome === 'dispatch_failed' || /dispatch|could not start|livekit/i.test(outcome)) return 'Could not start; retrying';
  if (/^outside the calling window/.test(outcome)) return `Deferred: ${outcome}`;
  if (/do-not-call|consent|allowlist|time zone unknown/.test(outcome)) return `Blocked: ${outcome}`;
  return END_REASON_WORDS[outcome] ?? outcome.replace(/_/g, ' ');
}

const CODE_TO_KIND: Record<OutboundStatusCode, OutboundStatusKind> = {
  due: 'Due',
  deferred: 'Deferred',
  retry_scheduled: 'Retry',
  dispatch_retrying: 'DispatchRetrying',
  calling: 'Calling',
  done: 'Done',
  failed: 'Failed',
  blocked: 'Blocked',
};

/** One status per job, from statusCode when the API sends it (Phase 2), else from the stored fields. */
export function deriveOutboundStatus(job: Pick<OutboundJob, 'status' | 'outcome' | 'attempts' | 'statusCode' | 'maxAttempts'>): OutboundStatus {
  let code: OutboundStatusCode;
  if (job.statusCode) code = job.statusCode;
  else if (job.status === 'blocked') code = 'blocked';
  else if (job.status === 'failed') code = 'failed';
  else if (job.status === 'done') code = 'done';
  else if (job.status === 'calling') code = 'calling';
  else if (job.outcome && /^outside the calling window/.test(job.outcome)) code = 'deferred';
  else if (job.outcome && outcomeWords(job.outcome) === 'Could not start; retrying') code = 'dispatch_retrying';
  else if (job.attempts > 0) code = 'retry_scheduled';
  else code = 'due';
  const kind = CODE_TO_KIND[code];
  const max = job.maxAttempts ?? 3;
  const outcome = code === 'failed' ? `Not reached after ${max} tries` : outcomeWords(job.outcome);
  const label: Record<OutboundStatusKind, string> = {
    Due: 'Due',
    Deferred: 'Deferred',
    Retry: 'Retry scheduled',
    DispatchRetrying: 'Could not start',
    Calling: 'Calling',
    Done: 'Done',
    Failed: 'Failed',
    Blocked: 'Blocked: never dialed',
  };
  const tone: Record<OutboundStatusKind, OutboundStatus['tone']> = {
    Due: 'neutral',
    Deferred: 'check',
    Retry: 'neutral',
    DispatchRetrying: 'check',
    Calling: 'accent',
    Done: 'live',
    Failed: 'neutral',
    Blocked: 'blocked',
  };
  return { kind, code, label: label[kind], outcome, tone: tone[kind] };
}

export const OUTBOUND_REASON_WORDS: Record<string, string> = {
  appointment_reminder: 'Appointment reminder',
  lab_results_ready: 'Lab results ready',
};

// ---- Desk alerts ----

export const NO_TRANSLATION_ALERT_COUNT = 3;
export const NO_TRANSLATION_ALERT_WINDOW_MS = 60_000;

/** 'Translation service failing' once 3 no-translation items arrive within 60 s (client-derived). */
export function translationFailing(noTranslationTimes: number[], now: number): boolean {
  return noTranslationTimes.filter((t) => now - t <= NO_TRANSLATION_ALERT_WINDOW_MS).length >= NO_TRANSLATION_ALERT_COUNT;
}
