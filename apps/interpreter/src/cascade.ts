import { type llm, stt as sttTypes, telemetry, type tts as ttsTypes } from '@livekit/agents';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { type Context, context as otelContext, trace } from '@opentelemetry/api';
import { BUILT_IN, languagesOf, type PackBody } from '@desk/packs';
import { SAMPLE_RATE } from './bridge.ts';
import { type GuardReport, type Playback, captionId, reasonsOf } from './topics.ts';
import { guardedTranslate, invented, inventedFindings, needsGuard, translateOnce, translationContext, type TranslationRequest } from './translate.ts';
import { SentenceTimer, VoiceActivity } from './commit.ts';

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
}

export interface Direction {
  speaker: 'caller' | 'operator';
  /** The speaker's language; for the caller it may be unknown and is detected. */
  from: () => Lang | undefined;
  to: () => Lang | undefined;
}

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
  tts: (language: Lang) => ttsTypes.TTS;
  conversation: Conversation;
  onCaption: (c: Caption) => void;
  onStages: (t: StageTimes) => void;
  /** Every guard decision on a sentence with critical details. */
  onGuard?: (g: { direction: string; voiced: boolean; retried: boolean; reasons: string[] }) => void;
  /** How long to wait after a final transcript without end punctuation before treating it as a sentence. */
  commitAfterMs?: number;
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
/** The text ends on a word nothing finished ends on ("setenta y", "two point", "doce de"). */
export function hangsOn(text: string, lang: Lang | undefined): boolean {
  const last = fold(text.trim()).match(/[\p{L}']+$/u)?.[0];
  if (!last || /[.,;:?!]$/.test(text.trim())) return false;
  const words = lang ? LANGUAGES[lang].connectors : LANGS.flatMap((l) => LANGUAGES[l].connectors);
  return (words as readonly string[]).includes(last);
}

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
    const quiet = new SentenceTimer(() => commit(), deps.commitAfterMs ?? 700, 4000, undefined, () => voice.active());
    const commit = () => {
      quiet.cancel();
      const text = pending.trim();
      act?.set(`${dir.speaker}:heard`, false);
      if (!text) return;
      pending = '';
      const id = captionId(attempt, nextId++);
      const voice = pendingVoice;
      pendingVoice = undefined;
      const stamps: Job['stamps'] = { speechEnd: pendingEnd, final: pendingFinalAt, commit: performance.now() };
      deps.onCaption({ speaker: dir.speaker, kind: 'source', language: dir.from() ?? 'und', text, id, ...(voice ? { voice } : {}) });
      enqueue({ id, stamps, audio: translate(text, id, stamps) });
    };

    void (async () => {
      for await (const ev of stream) {
        const alt = ev.alternatives?.[0];
        if (!alt?.text.trim()) continue;
        if (ev.type === sttTypes.SpeechEventType.INTERIM_TRANSCRIPT) {
          act?.touch();
          quiet.speaking();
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
          if (/[.?!]["')\]]?$/.test(pending.trim())) commit();
          else quiet.piece(hangsOn(pending, dir.from()));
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

    /** Starts translating now; the audio is buffered until it is this sentence's turn to play. */
    function translate(text: string, id: string, stamps: Job['stamps']): AsyncIterable<AudioFrame> {
      const ch = channel<AudioFrame>();
      void produce(text, id, stamps, ch).catch(() => {}).finally(() => ch.close());
      return ch;
    }

    async function produce(text: string, id: string, stamps: Job['stamps'], ch: Channel<AudioFrame>): Promise<void> {
      const from = dir.from() ?? langs.staff;
      const to = dir.to() ?? langs.staff;
      if (from === to) {
        // Same language both sides (for example an English caller detected late): re-speak, never drop.
        deps.conversation.add(dir.speaker, text);
        const tts = deps.tts(to);
        const out = tts.stream();
        out.pushText(text);
        out.flush();
        out.endInput();
        stamps.firstToken = performance.now();
        deps.onCaption({ speaker: dir.speaker, kind: 'translation', language: to, text, id });
        try {
          for await (const ev of out) {
            if (typeof ev === 'symbol') continue;
            stamps.firstAudio ??= performance.now();
            for (const r of resample(ev.frame)) ch.push(r);
          }
        } finally {
          await tts.close().catch(() => {});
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
      };
      deps.conversation.add(dir.speaker, text);
      const parent = deps.traceContext ?? otelContext.active();
      const span = telemetry.tracer.startSpan({ name: 'interpret_sentence', context: parent, attributes: { 'interp.direction': `${from}->${to}`, 'interp.speaker': dir.speaker } });
      // Everything below runs in the sentence's span, so the SDK's LLM and voice spans nest inside it.
      return otelContext.with(trace.setSpan(parent, span), async () => {

        if (needsGuard(text, from, pack)) {
          // Numbers, doses or medications: the whole translation is checked before a word of it is spoken.
          span.setAttribute('interp.guarded', true);
          const verdict = await guardedTranslate((r) => translateOnce(deps.llm, r), request).finally(() => (stamps.firstToken ??= performance.now()));
          deps.onGuard?.({ direction: dir.speaker, voiced: verdict.voice, retried: verdict.voice && verdict.retried, reasons: verdict.voice ? [] : verdict.reasons });
          report(
            id,
            verdict.voice ? (verdict.retried ? 'retried' : 'voiced') : verdict.empty ? 'empty' : 'held',
            'before',
            reasonsOf(verdict.found),
          );
          if (!verdict.voice) {
            span.setAttribute('interp.blocked', true);
            span.end();
            deps.onCaption({ speaker: dir.speaker, kind: 'blocked', language: to, text: `Not spoken: ${verdict.reasons.join('; ')}. Ask them to repeat it, or read it back.`, id });
            return;
          }
          deps.onCaption({ speaker: dir.speaker, kind: 'translation', language: to, text: verdict.text, id });
          if (verdict.advisory.length) deps.onCaption({ speaker: dir.speaker, kind: 'flag', language: to, text: verdict.advisory.join('; '), id });
          deps.conversation.add(`${dir.speaker} (translated)`, verdict.text);
          const tts = deps.tts(to);
          const out = tts.stream();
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
            await tts.close().catch(() => {});
          }
          return;
        }

        // No critical details: stream for speed, then check nothing was invented.
        const ctx = translationContext(request);
        const tts = deps.tts(to);
        const out = tts.stream();
        let translation = '';
        void (async () => {
          try {
            for await (const chunk of deps.llm.chat({ chatCtx: ctx })) {
              const d = chunk.delta?.content;
              if (!d) continue;
              stamps.firstToken ??= performance.now();
              translation += d;
              out.pushText(d);
            }
          } finally {
            out.flush();
            out.endInput();
            if (!translation.trim()) {
              deps.onCaption({ speaker: dir.speaker, kind: 'blocked', language: to, text: 'Not spoken: no translation came back. Ask them to repeat it.', id });
              report(id, 'empty', null);
            } else deps.onCaption({ speaker: dir.speaker, kind: 'translation', language: to, text: translation.trim(), id });
            const added = invented(text, from, translation, to, pack);
            if (added.length) {
              deps.onCaption({ speaker: dir.speaker, kind: 'flag', language: to, text: added.join('; '), id });
              report(id, 'voiced', 'after', reasonsOf(inventedFindings(text, from, translation, to, pack)));
            }
            deps.conversation.add(`${dir.speaker} (translated)`, translation.trim());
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
          await tts.close().catch(() => {});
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
        try {
          for await (const frame of job.audio) {
            if (first) {
              first = false;
              deps.onPlayback?.({ captionId: job.id, phase: 'playing' });
              const s = job.stamps;
              const playing = performance.now();
              deps.onStages({
                direction: `${dir.speaker}`,
                stt: s.final - s.speechEnd,
                commit: s.commit - s.final,
                llm: (s.firstToken ?? playing) - s.commit,
                tts: (s.firstAudio ?? playing) - (s.firstToken ?? s.commit),
                queue: playing - (s.firstAudio ?? playing),
                total: playing - s.speechEnd,
              });
            }
            yield frame;
            act?.touch();
          }
          // Only a sentence that was heard is 'played'; a held one never started.
          if (!first) deps.onPlayback?.({ captionId: job.id, phase: 'played' });
        } finally {
          act?.add(`${dir.speaker}:sentences`, -1);
        }
      }
    } finally {
      quiet.cancel();
      await stt.close().catch(() => {});
    }
  };
}
