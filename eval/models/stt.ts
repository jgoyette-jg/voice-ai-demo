/**
 * Speech-to-text candidates on phone-quality English and Spanish (eval/audio/*-phone.wav, made by
 * tts.ts --phrases): latency from the end of speech to the final transcript, word error rate, whether
 * the clinically important tokens survive, and the language the model reports.
 *   tsx --env-file=.env eval/models/stt.ts
 *
 * Audio is streamed in real time, as a call would, after half a second of silence so the connection
 * is already open when speech starts.
 */
import { BUILT_IN, guardFor } from '@desk/packs';

/** These evals measure the clinic pack. */
const guard = guardFor(BUILT_IN.clinic!);
const extract = guard.extract.bind(guard);
const compare = guard.compare.bind(guard);
import { inference, stt as sttTypes } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { frames, median, PHRASES, type Phrase, pool, readWav, saveResults, sleep, wer } from './common.ts';

interface Candidate {
  model: string;
  /** 'auto' passes the model's multilingual mode; 'given' passes the phrase's own language. */
  mode: 'auto' | 'given';
  language?: string;
  options?: Record<string, unknown>;
}

const CANDIDATES: Candidate[] = [
  { model: 'deepgram/flux-general-multi', mode: 'auto', language: 'multi', options: { language_hint: ['en', 'es'] } },
  { model: 'deepgram/nova-3', mode: 'auto', language: 'multi' },
  { model: 'assemblyai/universal-streaming-multilingual', mode: 'auto', language: 'multi' },
  { model: 'speechmatics/oak-1', mode: 'auto', language: 'multi' },
  { model: 'google/gemini-3.5-transcribe-live', mode: 'auto' },
  { model: 'assemblyai/assemblyai-stt-3-7-realtime-agent', mode: 'given' },
  { model: 'assemblyai/universal-3-6-pro', mode: 'given' },
  { model: 'cartesia/ink-whisper', mode: 'given' },
  { model: 'speechmatics/linden-1', mode: 'given' },
  { model: 'xai/stt-2', mode: 'given' },
  { model: 'meta/muse-voice-transcribe-1.0', mode: 'given' },
  { model: 'openai/gpt-live-transcribe', mode: 'given' },
];

interface Result {
  model: string;
  mode: string;
  phrase: string;
  /** End of speech to the final transcript that completes the phrase. */
  finalMs?: number;
  firstInterimMs?: number;
  text?: string;
  wer?: number;
  entitiesOk?: boolean;
  reportedLanguage?: string;
  error?: string;
}

const audio = new Map(PHRASES.map((p) => [p.id, readWav(`eval/audio/${p.id}-phone.wav`)]));

/** Index just past the last sample above the noise floor: synthesized phrases end with silence. */
function lastVoiced(samples: Int16Array): number {
  for (let i = samples.length - 1; i >= 0; i--) if (Math.abs(samples[i]!) > 500) return i + 1;
  return samples.length;
}

// The SDK can throw from a background task while a stream closes. Record it and keep going.
let backgroundError: string | undefined;
process.on('uncaughtException', (err) => (backgroundError = err.message));
process.on('unhandledRejection', (err) => (backgroundError = (err as Error)?.message ?? String(err)));
const silence = (ms: number, rate: number) => new Int16Array((rate * ms) / 1000);

async function run(c: Candidate, ph: Phrase): Promise<Result> {
  const base: Result = { model: c.model, mode: c.mode, phrase: ph.id };
  const { samples, rate } = audio.get(ph.id)!;
  const language = c.mode === 'given' ? ph.lang : c.language;
  const stt = new inference.STT({ model: c.model as never, ...(language ? { language: language as never } : {}), ...(c.options ? { modelOptions: c.options as never } : {}) });
  const stream = stt.stream();
  const finals: Array<{ at: number; text: string; language?: string }> = [];
  let firstInterim: number | undefined;
  let speechStart = 0;
  let speechEnd = 0;
  let failed: string | undefined;
  const reader = (async () => {
    for await (const ev of stream) {
      const alt = ev.alternatives?.[0];
      if (ev.type === sttTypes.SpeechEventType.INTERIM_TRANSCRIPT && alt?.text && speechStart) firstInterim ??= performance.now();
      if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && alt?.text?.trim()) {
        finals.push({ at: performance.now(), text: alt.text.trim(), language: alt.language });
      }
    }
  })().catch((err: unknown) => (failed = (err as Error).message));

  // Paced on a clock rather than a sleep per frame, so timer drift does not slow the audio down.
  const push = async (pcm: Int16Array, onSample?: (index: number) => void) => {
    const start = performance.now();
    let i = 0;
    for (const f of frames(pcm, rate)) {
      stream.pushFrame(f as AudioFrame);
      onSample?.(i);
      i += f.samplesPerChannel;
      const due = start + (i / rate) * 1000;
      const wait = due - performance.now();
      if (wait > 0) await sleep(wait);
    }
  };
  await push(silence(500, rate));
  speechStart = performance.now();
  const voicedEnd = lastVoiced(samples);
  await push(samples, (i) => {
    if (!speechEnd && i + rate / 50 >= voicedEnd) speechEnd = performance.now();
  });
  // Keep feeding silence, as a live call does, until the transcript settles.
  const deadline = speechEnd + 5000;
  while (performance.now() < deadline && !failed) {
    await push(silence(100, rate));
    if (finals.length && performance.now() - finals.at(-1)!.at > 1200) break;
  }
  stream.endInput();
  await Promise.race([reader, sleep(3000)]);
  await stt.close().catch(() => {});

  failed ??= backgroundError;
  backgroundError = undefined;
  if (failed && !finals.length) return { ...base, error: failed.slice(0, 160) };
  if (!finals.length) return { ...base, error: 'no final transcript within 5 s of the end of speech' };
  const text = finals.map((f) => f.text).join(' ');
  const lang = ph.lang;
  return {
    ...base,
    finalMs: finals.at(-1)!.at - speechEnd,
    firstInterimMs: firstInterim ? firstInterim - speechStart : undefined,
    text,
    wer: wer(ph.text, text),
    entitiesOk: compare(extract(ph.text, lang), extract(text, lang)).blocking.length === 0,
    reportedLanguage: finals.find((f) => f.language)?.language,
  };
}

const jobs = CANDIDATES.flatMap((c) => PHRASES.map((ph) => ({ c, ph })));
const results = await pool(jobs, 1, async ({ c, ph }) => {
  const r = await run(c, ph).catch((err: unknown) => ({ model: c.model, mode: c.mode, phrase: ph.id, error: (err as Error).message.slice(0, 160) }) as Result);
  console.log(`${r.model.padEnd(46)} ${r.phrase}  ${r.error ?? `${r.finalMs!.toFixed(0)} ms  wer ${(r.wer! * 100).toFixed(0)}%  ${r.entitiesOk ? 'ok' : 'ENTITY MISS'}  lang=${r.reportedLanguage ?? '?'}`}`);
  return r;
});

const summary = CANDIDATES.map((c) => {
  const rs = results.filter((r) => r.model === c.model);
  const ok = rs.filter((r) => r.finalMs !== undefined);
  const langRight = ok.filter((r) => r.reportedLanguage?.slice(0, 2) === r.phrase.slice(0, 2)).length;
  return {
    model: c.model,
    mode: c.mode,
    ok: `${ok.length}/${rs.length}`,
    finalMedianMs: Math.round(median(ok.map((r) => r.finalMs!))),
    finalMaxMs: Math.round(Math.max(...ok.map((r) => r.finalMs!))),
    werMedian: +median(ok.map((r) => r.wer!)).toFixed(3),
    werEs: +median(ok.filter((r) => r.phrase.startsWith('es')).map((r) => r.wer!)).toFixed(3),
    entitiesOk: `${ok.filter((r) => r.entitiesOk).length}/${ok.length}`,
    languageCorrect: `${langRight}/${ok.length}`,
    error: rs.find((r) => r.error)?.error,
  };
});
console.table(summary.map(({ error, ...s }) => ({ ...s, error: error?.slice(0, 50) })));
console.log(`saved ${saveResults('stt', { phrases: PHRASES, results, summary })}`);
process.exit(0);
