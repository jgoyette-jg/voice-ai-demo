import { type llm, stt as sttTypes, telemetry, type tts as ttsTypes } from '@livekit/agents';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { type Context, context as otelContext, trace } from '@opentelemetry/api';
import { BUILT_IN, languagesOf, type PackBody } from '@desk/packs';
import { SAMPLE_RATE } from './bridge.ts';
import { type GuardReport, type Playback, type Turn, captionId, reasonsOf } from './topics.ts';
import { guardedTranslate, invented, inventedFindings, needsGuard, translateOnce, translationContext, type TranslationRequest } from './translate.ts';
import { SentenceTimer, VoiceActivity } from './commit.ts';
import type { Floor } from './floor.ts';

export type { Lang } from '@desk/domain';
import { fold, isLang, type Lang, LANGS, LANGUAGES } from '@desk/domain';

/** Who said what, recently, in both directions. Gives the translator the conversation's context. */
export class Conversation {
  private readonly lines: Array<{ who: string; text: string }> = [];
  callerLanguage: Lang | undefined;
  constructor(callerLanguage?: Lang) {
    this.callerLanguage = callerLanguage;
  }
  add(who: string, text: string): void {
    this.lines.push({ who, text });
    if (this.lines.length > 8) this.lines.shift();
  }
  recent(): string {
    return this.lines.map((l) => `${l.who}: ${l.text}`).join('\n');
  }
  /** For a handover: the replacement continues with the same context. */
  snapshot(): string[] {
    return this.lines.map((l) => `${l.who}: ${l.text}`);
  }
  seed(lines: string[]): void {
    for (const line of lines) {
      const at = line.indexOf(': ');
      if (at > 0) this.add(line.slice(0, at), line.slice(at + 2));
    }
  }
}

/**
 * Whether anything is in flight in either direction: words heard but not yet committed, sentences
 * queued or playing, speech in the last moments. A planned handover waits for all of it to be quiet,
 * so it lands at a pause and never cuts a sentence.
 */
export class Activity {
  private readonly counts = new Map<string, number>();
  private last = 0;
  touch(): void {
    this.last = performance.now();
  }
  add(key: string, n: number): void {
    this.counts.set(key, Math.max(0, (this.counts.get(key) ?? 0) + n));
    this.touch();
  }
  set(key: string, on: boolean): void {
    if ((this.counts.get(key) ?? 0) !== (on ? 1 : 0)) this.counts.set(key, on ? 1 : 0);
    if (on) this.touch();
  }
  idleFor(ms: number): boolean {
    return [...this.counts.values()].every((n) => n === 0) && performance.now() - this.last >= ms;
  }
}

/**
 * Voices on one phone line, numbered by first appearance from the speech-to-text's speaker labels.
 * A hint for the operator, never an identity: voice 1 is whoever spoke first, not "the patient", and
 * the labels merge two people at different distances without saying so (decisions.md, 11).
 *
 * A label counts as a voice only once it has carried `minWords` words (3). Streaming diarization is
 * unstable at the start: on call b1f15f3e one synthetic voice was "Hola." under one label and
 * everything after under another, which showed "another voice" and changed the caller's role in the
 * translation prompt. Until a label has said enough, its words go with voice 1.
 */
export class Voices {
  private readonly words = new Map<string, number>();
  private readonly ids: string[] = [];
  // 3: a relabelled greeting ("Hola.") is 1 or 2 words; a family member's correction ("No, son 850.")
  // is rarely shorter than 3, and attributing that to the patient is the worse mistake.
  constructor(private readonly minWords = 3) {}
  /** The voice number for a label; undefined when the recognizer gave none. */
  see(label: string | null | undefined, words = 1): number | undefined {
    if (label === null || label === undefined || label === '') return undefined;
    const said = (this.words.get(label) ?? 0) + words;
    this.words.set(label, said);
    if (!this.ids.includes(label) && said >= this.minWords) this.ids.push(label);
    const n = this.ids.indexOf(label);
    return n >= 0 ? n + 1 : 1;
  }
  /** Voices that have said enough to be told apart. */
  get count(): number {
    return this.ids.length;
  }
}

/** The label a final transcript carries: its own, else the one most of its words carry. */
export function labelOf(alt: { speakerId?: string | null; words?: Array<{ speakerId?: string | null }> }): string | undefined {
  if (alt.speakerId) return alt.speakerId;
  const counts = new Map<string, number>();
  for (const w of alt.words ?? []) if (w.speakerId) counts.set(w.speakerId, (counts.get(w.speakerId) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

export interface Caption {
  speaker: 'caller' | 'operator';
  /** Which voice on the caller's line said it, by first appearance, when the line has diarization. */
  voice?: number;
  /** `blocked`: not spoken, the guard found critical details changed. `flag`: spoken, but check it. */
  kind: 'interim' | 'source' | 'translation' | 'blocked' | 'flag';
  language: string;
  text: string;
  /** `${attempt}:${n}` (topics.ts). Lines with the same id belong to one sentence; `${attempt}:0` is the interim. */
  id: string;
}

/** Milliseconds for one sentence, each measured from the end of the speaker's speech. */
export interface StageTimes {
  direction: string;
  /** End of speech to the final transcript. */
  stt: number;
  /** Final transcript to the decision that the sentence is complete. */
  commit: number;
  /** Commit to the translation's first token. */
  llm: number;
  /** First token to the first translated audio. */
  tts: number;
  /** Translated audio ready to the moment it starts playing (waiting behind earlier sentences). */
  queue: number;
  /** End of speech to the listener's first translated audio: what the listener experiences. */
  total: number;
  /** LLM requests made for this sentence, cancelled drafts and guard retries included. */
  requests: number;
  /** 1 when the audio played was a draft started before the commit (L1), else 0. */
  drafted: number;
}

export interface Direction {
  speaker: 'caller' | 'operator';
  /** The speaker's language; for the caller it may be unknown and is detected. */
  from: () => Lang | undefined;
  to: () => Lang | undefined;
  /**
   * In person (docs/in-person.md): calls back each time this lane's speaker presses the push-to-talk
   * button, and lets it go. Everything said in one hold is one turn: one line, one translation. Returns
   * a function that stops listening. Absent on a phone call, where only punctuation and quiet say a
   * sentence is over.
   */
  turns?: (on: (phase: Turn['phase']) => void) => () => void;
  /** In person: both lanes play on one tablet, so each sentence waits for the floor (floor.ts). */
  floor?: Pick<Floor, 'take'>;
}

/**
 * After a push-to-talk turn ends, how long to wait for the speech-to-text's last words before committing
 * what it has heard. The flush (a Deepgram Finalize) normally answers well inside this; whether the
 * Inference gateway passes it on is not yet measured, and this bounds the wait either way.
 */
export const TURN_SETTLE_MS = 600;
/** Once the flushed tail of a finished turn arrives: a moment for any piece still behind it. */
export const TURN_TAIL_MS = 120;

export interface CascadeDeps {
  /** In-flight work, so a handover can wait for a pause. */
  activity?: Activity;
  /** The caller's line only: speaker labels, numbered. */
  voices?: Voices;
  /** The call's pack: how the prompt names each side, the setting, the glossary. */
  pack?: PackBody;
  /** The job's trace context: each sentence's span is its child, however the sentence loop was started. */
  traceContext?: Context;
  stt: () => sttTypes.STT;
  llm: llm.LLM;
  /**
   * The voice for a language. The cascade opens a stream on it per sentence and never closes the voice
   * itself: the caller keeps one per language for the call (KeptVoices) and closes it at the end.
   */
  tts: (language: Lang) => ttsTypes.TTS;
  conversation: Conversation;
  onCaption: (c: Caption) => void;
  onStages: (t: StageTimes) => void;
  /** Every guard decision on a sentence with critical details. */
  onGuard?: (g: { direction: string; voiced: boolean; retried: boolean; reasons: string[] }) => void;
  /** How long to wait after a final transcript without end punctuation before treating it as a sentence. */
  commitAfterMs?: number;
  /**
   * L2: the shorter wait for a piece that reads as a finished sentence, with no negation or hold word
   * in it (readsComplete). Defaults to commitAfterMs, which turns it off; the worker sets it
   * (INTERP_COMPLETE_MS).
   */
  commitCompleteMs?: number;
  /**
   * Translate and voice a sentence without end punctuation while waiting to commit it, holding the
   * audio until it commits unchanged (docs/prd.md, L1). Default on; INTERP_DRAFTS=0 turns it off.
   */
  drafts?: boolean;
  /** This interpreter's attempt, for caption ids. */
  attempt?: number;
  /** Every guard decision, structured, for the operator's 'guard' topic. */
  onGuardReport?: (g: GuardReport) => void;
  /** A translated sentence queued, starting to play, and played to its end. */
  onPlayback?: (p: Playback) => void;
  /** The caller's language, the moment it is detected from their speech. */
  onLanguage?: (language: Lang) => void;
}

interface Job {
  id: string;
  audio: AsyncIterable<AudioFrame>;
  stamps: { speechEnd: number; final: number; commit: number; firstToken?: number; firstAudio?: number };
  requests: number;
  drafted: boolean;
}

/**
 * Where a translation's side effects go: captions, guard reports, the conversation's context. Live, each
 * runs at once. Held (a draft), they wait: released in order if the draft is adopted, dropped if it is
 * cancelled, so a sentence that was never committed is never captioned, logged or remembered.
 */
export class Effects {
  private queue: Array<() => void> | undefined;
  constructor(held: boolean) {
    if (held) this.queue = [];
  }
  run = (effect: () => void): void => {
    if (this.queue) this.queue.push(effect);
    else effect();
  };
  /** Runs what was held, in order, and everything after at once. */
  release(): void {
    const q = this.queue ?? [];
    this.queue = undefined;
    for (const e of q) e();
  }
}

/** A translation started before its sentence committed (L1). */
interface Draft {
  text: string;
  from: Lang;
  to: Lang;
  id: string;
  stamps: Job['stamps'];
  audio: AsyncIterable<AudioFrame>;
  effects: Effects;
  abort: AbortController;
  requests: { n: number };
  /** The unfinished sentence it continues, as passed to the translator: adopted only if still the same. */
  continues: string | undefined;
}

let nextId = 1;

interface Channel<T> extends AsyncIterable<T> {
  push(v: T): void;
  close(): void;
}

/** An unbounded queue that is also an async iterable: written by a producer that runs ahead of the reader. */
function channel<T>(): Channel<T> {
  const items: T[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  return {
    push(v) {
      items.push(v);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const v = items.shift();
        if (v !== undefined) {
          yield v;
          continue;
        }
        if (closed) return;
        await new Promise<void>((r) => (wake = r));
        wake = undefined;
      }
    },
  };
}

/**
 * One direction of interpretation: speech in one language, speech out in the other. Sentences are
 * committed from final transcripts, translated with the recent conversation as context, and spoken in
 * order. A sentence that arrives while another is playing waits; nothing is dropped.
 */
/** The text ends on a word nothing finished ends on ("setenta y", "two point", "doce de"): a number cut in half. */
export function hangsOn(text: string, lang: Lang | undefined): boolean {
  const last = fold(text.trim()).match(/[\p{L}']+$/u)?.[0];
  if (!last || /[.,;:?!]$/.test(text.trim())) return false;
  return (lang ? [lang] : LANGS).some((l) => (LANGUAGES[l].connectors as readonly string[]).includes(last));
}

/**
 * The text ends on a negation without end punctuation ("Ya no", "You don't"): its verb is probably
 * coming, and a negation translated apart from its verb came out flipped ("Ya no | tomo la warfarina"
 * as "Not anymore. / I take warfarin."). It waits longer for the rest (NEGATED_MS), but not to the 4 s
 * cap: a caller's plain "no" without the recognizer's period must not leave the operator in silence.
 */
export function endsNegated(text: string, lang: Lang | undefined): boolean {
  const last = fold(text.trim()).match(/[\p{L}']+$/u)?.[0];
  if (!last || /[.,;:?!]$/.test(text.trim())) return false;
  return (lang ? [lang] : LANGS).some((l) => LANGUAGES[l].negation.test(last));
}

/**
 * L3: one voice per language, kept for the call. A new voice object per sentence opened a new
 * connection to the provider each time: text to first audio p50 239 ms, against 108 ms on a kept one
 * (eval/interp/voiceReuse.ts). One per lane, so a lane's streams (a draft and the sentence before it)
 * share a connection, and the two lanes do not.
 */
export class KeptVoices {
  private readonly voices = new Map<Lang, ttsTypes.TTS>();
  constructor(private readonly make: (language: Lang) => ttsTypes.TTS) {}
  get = (language: Lang): ttsTypes.TTS => {
    let v = this.voices.get(language);
    if (!v) this.voices.set(language, (v = this.make(language)));
    return v;
  };
  async close(): Promise<void> {
    const all = [...this.voices.values()];
    this.voices.clear();
    await Promise.all(all.map((v) => v.close().catch(() => {})));
  }
}

/**
 * L2: the text does not read as a finished sentence, so it waits the full quiet spell. It ends on a
 * connector, a word a finished sentence does not end on (an article, an auxiliary, a negation: "I
 * don't", "Ya no"), or a number that may still be going on ("quinientos", "500"). Anything else may be
 * committed after a shorter pause.
 */
export function endsOpen(text: string, lang: Lang | undefined): boolean {
  const t = text.trim();
  if (/[.?!]["')\]]?$/.test(t)) return false;
  if (hangsOn(t, lang) || endsNegated(t, lang) || /[,;:]$/.test(t)) return true;
  const words = fold(t).match(/[\p{L}']+|\d+(?:[.,]\d+)*/gu) ?? [];
  const last = words.at(-1);
  if (!last) return true;
  return (lang ? [lang] : LANGS).some((l) => {
    const L = LANGUAGES[l];
    const isNumber = (w: string | undefined) => !!w && (/^\d/.test(w) || L.numbers.has(w));
    // A number in the last two words: a dose often goes on with how often ("500 miligramos | dos
    // veces al día", eval:call when the recognizer left the comma out).
    return (L.openEnds as readonly string[]).includes(last) || isNumber(last) || isNumber(words.at(-2));
  });
}

/**
 * L2: a piece without end punctuation that may be committed after the short pause. It reads as
 * finished (not endsOpen), has at least three words, and carries no negation or hold word: a negated
 * or limiting clause is the one whose meaning the rest of the sentence most often changes ("Never take
 * it | on an empty stomach", "No tengo dolor | en el pecho, solo en la espalda").
 */
export function readsComplete(text: string, lang: Lang | undefined): boolean {
  if (endsOpen(text, lang)) return false;
  const words = fold(text).match(/[\p{L}']+|\d+/gu) ?? [];
  if (words.length < MIN_EARLY_WORDS) return false;
  return !(lang ? [lang] : LANGS).some((l) => {
    const L = LANGUAGES[l];
    return L.negation.test(words.join(' ')) || words.some((w) => (L.holdWords as readonly string[]).includes(w));
  });
}
const MIN_EARLY_WORDS = 3;
/** How long after a sentence committed without end punctuation the next piece still continues it. */
const CONTINUE_MS = 5000;

export function cascade(deps: CascadeDeps, dir: Direction) {
  const pack = deps.pack ?? BUILT_IN.clinic!;
  const roles = pack.interpretation;
  const langs = languagesOf(pack);
  return async function* (frames: AsyncIterable<AudioFrame>, signal: AbortSignal): AsyncIterable<AudioFrame> {
    const stt = deps.stt();
    const stream = stt.stream();
    // Wall-clock time of each pushed frame, to turn the transcript's speech end time into a moment.
    const clock: Array<{ endSec: number; wall: number }> = [];
    let pushedSec = 0;
    const wallAt = (sec: number) => clock.find((c) => c.endSec >= sec)?.wall ?? performance.now();
    // The sound itself: whether the speaker is still talking, known before any transcript is.
    const voice = new VoiceActivity();

    void (async () => {
      for await (const f of frames) {
        if (signal.aborted) break;
        stream.pushFrame(f);
        voice.hear(f.data);
        pushedSec += f.samplesPerChannel / f.sampleRate;
        clock.push({ endSec: pushedSec, wall: performance.now() });
        if (clock.length > 3000) clock.splice(0, 1000);
      }
      stream.endInput();
    })().catch(() => {});

    const jobs: Job[] = [];
    let wake: (() => void) | undefined;
    const act = deps.activity;
    const enqueue = (j: Job) => {
      jobs.push(j);
      act?.add(`${dir.speaker}:sentences`, 1);
      deps.onPlayback?.({ captionId: j.id, phase: 'queued' });
      wake?.();
    };
    const attempt = deps.attempt ?? 0;
    const report = (id: string, outcome: GuardReport['outcome'], kind: GuardReport['kind'], reasons: GuardReport['reasons'] = []) =>
      deps.onGuardReport?.({ captionId: id, attempt, direction: dir.speaker, outcome, kind, reasons });

    // Transcripts -> sentences -> translation jobs.
    let pending = '';
    let pendingVoice: number | undefined;
    let pendingEnd = 0;
    let pendingFinalAt = 0;
    // A sentence without end punctuation waits for quiet; partials mean the speaker is still going.
    const quietMs = deps.commitAfterMs ?? 700;
    const quiet = new SentenceTimer(() => commit(), quietMs, 4000, undefined, () => voice.active(), deps.commitCompleteMs ?? quietMs);
    // L1: the translation of the words heard so far, started while waiting to commit them.
    let draft: Draft | undefined;
    // The last sentence committed without end punctuation, while its rest may still come: the next
    // piece is translated as its continuation.
    let unfinished: { text: string; at: number } | undefined;
    const continuing = () => (unfinished && performance.now() - unfinished.at < CONTINUE_MS ? unfinished.text : undefined);
    // LLM requests of drafts cancelled since the last commit: the next sentence's cost.
    let wasted = 0;
    const cancelDraft = () => {
      if (!draft) return;
      draft.abort.abort();
      wasted += draft.requests.n;
      draft = undefined;
    };
    const startDraft = (text: string) => {
      cancelDraft();
      const from = dir.from() ?? langs.staff;
      const to = dir.to() ?? langs.staff;
      const id = captionId(attempt, nextId++);
      const stamps: Job['stamps'] = { speechEnd: pendingEnd, final: pendingFinalAt, commit: Number.NaN };
      const continues = continuing();
      const d: Draft = { text, from, to, id, stamps, effects: new Effects(true), abort: new AbortController(), requests: { n: 0 }, audio: undefined as never, continues };
      d.audio = translate(text, id, stamps, { from, to, effects: d.effects, signal: d.abort.signal, requests: d.requests, continues });
      draft = d;
    };
    const commit = () => {
      quiet.cancel();
      const text = pending.trim();
      act?.set(`${dir.speaker}:heard`, false);
      if (!text) return cancelDraft();
      pending = '';
      const voice = pendingVoice;
      pendingVoice = undefined;
      const now = performance.now();
      // The draft is used only if it translated exactly these words, between the same languages.
      const continues = continuing();
      const d = draft && draft.text === text && draft.continues === continues && draft.from === (dir.from() ?? langs.staff) && draft.to === (dir.to() ?? langs.staff) ? draft : undefined;
      if (d) draft = undefined;
      else cancelDraft();
      const id = d?.id ?? captionId(attempt, nextId++);
      const stamps: Job['stamps'] = d ? Object.assign(d.stamps, { speechEnd: pendingEnd, final: pendingFinalAt, commit: now }) : { speechEnd: pendingEnd, final: pendingFinalAt, commit: now };
      deps.onCaption({ speaker: dir.speaker, kind: 'source', language: dir.from() ?? 'und', text, id, ...(voice ? { voice } : {}) });
      const requests = d?.requests ?? { n: 0 };
      const audio = d ? d.audio : translate(text, id, stamps, { requests, ...(continues ? { continues } : {}) });
      unfinished = /[.?!]["')\]]?$/.test(text) ? undefined : { text: continues ? `${continues} ${text}` : text, at: now };
      d?.effects.release(); // its captions and guard report now, after the source line
      const before = wasted;
      wasted = 0;
      enqueue({ id, stamps, audio, drafted: !!d, get requests() { return before + requests.n; } });
    };

    // Push-to-talk (in person): one hold is one turn. While the button is held nothing is committed: the
    // pieces are collected, whatever their punctuation and pauses. Letting go ends the turn, and nothing
    // said later can continue it, so none of the waits for a sentence's rest apply: it is committed as
    // soon as the speech-to-text has given its last words, or TURN_SETTLE_MS after the release at most.
    let holding = false;
    let turnOver: ReturnType<typeof setTimeout> | undefined;
    const endTurn = () => {
      clearTimeout(turnOver);
      turnOver = undefined;
      commit();
      unfinished = undefined; // a finished turn: the next one is never translated as its continuation
    };
    const stopTurns = dir.turns?.((phase) => {
      holding = phase === 'start';
      if (holding) return quiet.cancel();
      stream.flush();
      if (pending.trim() && deps.drafts !== false) startDraft(pending.trim()); // probably all of it
      clearTimeout(turnOver);
      turnOver = setTimeout(endTurn, TURN_SETTLE_MS);
    });
    signal.addEventListener('abort', () => (stopTurns?.(), clearTimeout(turnOver)), { once: true });

    void (async () => {
      for await (const ev of stream) {
        const alt = ev.alternatives?.[0];
        // An empty final after a turn ended answers the flush: there is nothing more to wait for.
        if (turnOver && ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && !alt?.text.trim()) {
          endTurn();
          continue;
        }
        if (!alt?.text.trim()) continue;
        if (ev.type === sttTypes.SpeechEventType.INTERIM_TRANSCRIPT) {
          act?.touch();
          if (!holding) quiet.speaking();
          deps.onCaption({ speaker: dir.speaker, kind: 'interim', language: alt.language ?? '', text: (pending + ' ' + alt.text).trim(), id: captionId(attempt, 0) });
        } else if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT) {
          if (dir.speaker === 'caller' && !deps.conversation.callerLanguage && isLang(alt.language) && langs.callers.includes(alt.language)) {
            deps.conversation.callerLanguage = alt.language; // detected from the caller's own speech
            deps.onLanguage?.(alt.language as Lang);
          }
          pending = `${pending} ${alt.text.trim()}`;
          pendingVoice = deps.voices?.see(labelOf(alt), alt.words?.length || alt.text.trim().split(/\s+/).length) ?? pendingVoice;
          act?.set(`${dir.speaker}:heard`, true);
          pendingEnd = wallAt(alt.endTime);
          pendingFinalAt = performance.now();
          if (turnOver) {
            // The tail of a turn already over: commit it in a moment, drafting it meanwhile.
            quiet.cancel();
            if (deps.drafts !== false) startDraft(pending.trim());
            clearTimeout(turnOver);
            turnOver = setTimeout(endTurn, TURN_TAIL_MS);
          } else if (holding) {
            // More may come: show the turn so far.
            deps.onCaption({ speaker: dir.speaker, kind: 'interim', language: alt.language ?? '', text: pending.trim(), id: captionId(attempt, 0) });
          } else if (/[.?!]["')\]]?$/.test(pending.trim())) commit();
          else {
            const kind = hangsOn(pending, dir.from()) ? 'hanging' : endsNegated(pending, dir.from()) ? 'negated' : readsComplete(pending, dir.from()) ? 'complete' : 'open';
            quiet.piece(kind);
            // A sentence left on "setenta y" or "ya no" will almost surely go on: no draft for it.
            if (deps.drafts !== false && kind !== 'hanging' && kind !== 'negated') startDraft(pending.trim());
            else cancelDraft();
          }
        }
      }
    })().catch(() => {});

    const resamplers = new Map<number, AudioResampler>();
    /** The sink publishes at 48 kHz; text-to-speech voices produce other rates. */
    function resample(f: AudioFrame): AudioFrame[] {
      if (f.sampleRate === SAMPLE_RATE) return [f];
      let r = resamplers.get(f.sampleRate);
      if (!r) resamplers.set(f.sampleRate, (r = new AudioResampler(f.sampleRate, SAMPLE_RATE, 1)));
      return r.push(f);
    }

    /**
     * Starts translating now; the audio is buffered until it is this sentence's turn to play. A draft
     * passes held effects and a signal: aborting it closes the LLM and voice streams.
     */
    function translate(
      text: string,
      id: string,
      stamps: Job['stamps'],
      o: { from?: Lang; to?: Lang; effects?: Effects; signal?: AbortSignal; requests: { n: number }; continues?: string | undefined },
    ): AsyncIterable<AudioFrame> {
      const ch = channel<AudioFrame>();
      void produce(text, id, stamps, ch, o).catch(() => {}).finally(() => ch.close());
      return ch;
    }

    async function produce(
      text: string,
      id: string,
      stamps: Job['stamps'],
      ch: Channel<AudioFrame>,
      o: { from?: Lang; to?: Lang; effects?: Effects; signal?: AbortSignal; requests: { n: number }; continues?: string | undefined },
    ): Promise<void> {
      const from = o.from ?? dir.from() ?? langs.staff;
      const to = o.to ?? dir.to() ?? langs.staff;
      const fx = (o.effects ?? new Effects(false)).run;
      const signal = o.signal;
      /** Closes a voice stream when the draft is cancelled. */
      const closeOnAbort = (out: { close(): void }) => signal?.addEventListener('abort', () => out.close(), { once: true });
      if (from === to) {
        // Same language both sides (for example an English caller detected late): re-speak, never drop.
        fx(() => deps.conversation.add(dir.speaker, text));
        const tts = deps.tts(to);
        const out = tts.stream();
        closeOnAbort(out);
        out.pushText(text);
        out.flush();
        out.endInput();
        stamps.firstToken = performance.now();
        fx(() => deps.onCaption({ speaker: dir.speaker, kind: 'translation', language: to, text, id }));
        try {
          for await (const ev of out) {
            if (typeof ev === 'symbol') continue;
            stamps.firstAudio ??= performance.now();
            for (const r of resample(ev.frame)) ch.push(r);
          }
        } finally {
          out.close(); // the stream only: the voice is kept for the call (L3, KeptVoices)
        }
        return;
      }
      const request: TranslationRequest = {
        text,
        from,
        to,
        // With more than one voice on the line, the model must not assume it is the patient talking.
        speaker: dir.speaker === 'caller' ? ((deps.voices?.count ?? 0) > 1 ? roles.callerUnsure : roles.caller) : roles.staff,
        pack,
        recent: deps.conversation.recent(),
        ...(o.continues ? { continues: o.continues } : {}),
      };
      fx(() => deps.conversation.add(dir.speaker, text));
      const parent = deps.traceContext ?? otelContext.active();
      const span = telemetry.tracer.startSpan({ name: 'interpret_sentence', context: parent, attributes: { 'interp.direction': `${from}->${to}`, 'interp.speaker': dir.speaker, 'interp.draft': !!signal } });
      signal?.addEventListener('abort', () => span.setAttribute('interp.draft_cancelled', true), { once: true });
      // Everything below runs in the sentence's span, so the SDK's LLM and voice spans nest inside it.
      return otelContext.with(trace.setSpan(parent, span), async () => {

        if (needsGuard(text, from, pack)) {
          // Numbers, doses or medications: the whole translation is checked before a word of it is spoken.
          span.setAttribute('interp.guarded', true);
          // A draft is guarded exactly like a committed sentence: one that fails is never voiced.
          const verdict = await guardedTranslate((r) => (o.requests.n++, translateOnce(deps.llm, r, signal)), request).finally(() => (stamps.firstToken ??= performance.now()));
          if (signal?.aborted) return span.end(); // cancelled: its verdict is about words that changed
          fx(() => deps.onGuard?.({ direction: dir.speaker, voiced: verdict.voice, retried: verdict.voice && verdict.retried, reasons: verdict.voice ? [] : verdict.reasons }));
          fx(() =>
            report(
              id,
              verdict.voice ? (verdict.retried ? 'retried' : 'voiced') : verdict.empty ? 'empty' : 'held',
              'before',
              reasonsOf(verdict.found),
            ),
          );
          if (!verdict.voice) {
            span.setAttribute('interp.blocked', true);
            span.end();
            fx(() => deps.onCaption({ speaker: dir.speaker, kind: 'blocked', language: to, text: `Not spoken: ${verdict.reasons.join('; ')}. Ask them to repeat it, or read it back.`, id }));
            return;
          }
          fx(() => deps.onCaption({ speaker: dir.speaker, kind: 'translation', language: to, text: verdict.text, id }));
          if (verdict.advisory.length) fx(() => deps.onCaption({ speaker: dir.speaker, kind: 'flag', language: to, text: verdict.advisory.join('; '), id }));
          fx(() => deps.conversation.add(`${dir.speaker} (translated)`, verdict.text));
          const tts = deps.tts(to);
          const out = tts.stream();
          closeOnAbort(out);
          out.pushText(verdict.text);
          out.flush();
          out.endInput();
          try {
            for await (const ev of out) {
              if (typeof ev === 'symbol') continue;
              stamps.firstAudio ??= performance.now();
              for (const r of resample(ev.frame)) ch.push(r);
            }
          } finally {
            span.end();
            out.close(); // the stream only: the voice is kept for the call (L3, KeptVoices)
          }
          return;
        }

        // No critical details: stream for speed, then check nothing was invented.
        const ctx = translationContext(request);
        const tts = deps.tts(to);
        const out = tts.stream();
        closeOnAbort(out);
        let translation = '';
        o.requests.n++;
        const reply = deps.llm.chat({ chatCtx: ctx });
        signal?.addEventListener('abort', () => reply.close(), { once: true });
        void (async () => {
          try {
            for await (const chunk of reply) {
              const d = chunk.delta?.content;
              if (!d) continue;
              stamps.firstToken ??= performance.now();
              translation += d;
              out.pushText(d);
            }
          } finally {
            if (!signal?.aborted) {
              out.flush();
              out.endInput();
              if (!translation.trim()) {
                fx(() => deps.onCaption({ speaker: dir.speaker, kind: 'blocked', language: to, text: 'Not spoken: no translation came back. Ask them to repeat it.', id }));
                fx(() => report(id, 'empty', null));
              } else fx(() => deps.onCaption({ speaker: dir.speaker, kind: 'translation', language: to, text: translation.trim(), id }));
              const added = invented(text, from, translation, to, pack);
              if (added.length) {
                fx(() => deps.onCaption({ speaker: dir.speaker, kind: 'flag', language: to, text: added.join('; '), id }));
                fx(() => report(id, 'voiced', 'after', reasonsOf(inventedFindings(text, from, translation, to, pack))));
              }
              const said = translation.trim();
              fx(() => deps.conversation.add(`${dir.speaker} (translated)`, said));
            }
          }
        })().catch(() => {});

        try {
          for await (const ev of out) {
            if (typeof ev === 'symbol') continue;
            stamps.firstAudio ??= performance.now();
            for (const r of resample(ev.frame)) ch.push(r);
          }
        } finally {
          span.end();
          out.close(); // the stream only: the voice is kept for the call (L3, KeptVoices)
        }
      });
    }

    // Play jobs in order. Translation of later sentences runs while earlier ones play.
    try {
      while (!signal.aborted) {
        const job = jobs.shift();
        if (!job) {
          await new Promise<void>((r) => {
            wake = r;
            signal.addEventListener('abort', () => r(), { once: true });
          });
          wake = undefined;
          continue;
        }
        // Start translating every queued sentence now; play them one after another.
        let first = true;
        let giveBack: (() => void) | undefined;
        /** When the listener will have heard all of it: the sink buffers up to a second ahead. */
        let heardBy = 0;
        try {
          for await (const frame of job.audio) {
            if (first) {
              giveBack = await dir.floor?.take(signal);
              if (signal.aborted) return;
              first = false;
              deps.onPlayback?.({ captionId: job.id, phase: 'playing' });
              const s = job.stamps;
              const playing = performance.now();
              // A draft's first token and audio may come before the commit: that overlap is the saving,
              // and those stages count from the commit, so they are 0 rather than negative.
              const token = Math.max(s.firstToken ?? playing, s.commit);
              deps.onStages({
                direction: `${dir.speaker}`,
                stt: s.final - s.speechEnd,
                commit: s.commit - s.final,
                llm: token - s.commit,
                tts: Math.max(s.firstAudio ?? playing, token) - token,
                queue: playing - Math.max(s.firstAudio ?? playing, s.commit),
                total: playing - s.speechEnd,
                requests: job.requests,
                drafted: job.drafted ? 1 : 0,
              });
            }
            heardBy = Math.max(heardBy, performance.now()) + (frame.samplesPerChannel / frame.sampleRate) * 1000;
            yield frame;
            act?.touch();
          }
          // Only a sentence that was heard is 'played'; a held one never started.
          if (!first) deps.onPlayback?.({ captionId: job.id, phase: 'played' });
        } finally {
          if (giveBack) setTimeout(giveBack, signal.aborted ? 0 : Math.max(0, heardBy - performance.now()));
          act?.add(`${dir.speaker}:sentences`, -1);
        }
      }
    } finally {
      quiet.cancel();
      cancelDraft();
      await stt.close().catch(() => {});
    }
  };
}
