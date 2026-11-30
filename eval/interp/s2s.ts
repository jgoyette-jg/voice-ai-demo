/**
 * The interpretation eval for OpenAI's speech-to-speech translation, on the same 24 clinic sentences
 * and the same phone-quality audio as the cascade (eval/interp/run.ts; run that first, it makes the
 * audio). Each sentence goes through a fresh session in real time, in 200 ms chunks, then silence.
 *
 * Scored the same way: do the numbers, units and medications in the script survive into what the
 * service says it said (its output transcript)? Latency: from the end of the speech to the first
 * translated audio, which can be negative, since the service speaks while the speaker is still talking.
 *   tsx --env-file=.env eval/interp/s2s.ts
 */
import { BUILT_IN, guardFor } from '@desk/packs';

/** These evals measure the clinic pack. */
const guard = guardFor(BUILT_IN.clinic!);
const extract = guard.extract.bind(guard);
const compare = guard.compare.bind(guard);
import { TranslationSession } from '../../apps/interpreter/src/s2s.ts';
import { median, readWav, saveResults, sleep, writeWav } from '../models/common.ts';
import { CASES } from './cases.ts';

const key = process.env.OPENAI_API_KEY;
if (!key) throw new Error('OPENAI_API_KEY is not set');
const RATE = 24_000;
const ALL_CONDITIONS = [
  { name: 'clean', file: 'clean', noise: null },
  { name: 'noisy', file: 'noisy', noise: null },
  { name: 'noisy + its noise reduction', file: 'noisy', noise: 'near_field' },
] as const;
// `--only clean` runs one condition.
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
const CONDITIONS = ALL_CONDITIONS.filter((c) => !only || c.name === only);

/** Seconds from the start of the file to the last sample louder than speech-level noise. */
function speechEnd(samples: Int16Array): number {
  const win = RATE / 50;
  for (let i = samples.length - win; i > 0; i -= win) {
    let sum = 0;
    for (let j = i; j < i + win; j++) sum += samples[j]! * samples[j]!;
    if (Math.sqrt(sum / win) > 1500) return (i + win) / RATE;
  }
  return samples.length / RATE;
}

interface Row {
  case: string;
  condition: string;
  output: string;
  input: string;
  intact: boolean;
  blocking: string[];
  firstAudioMs: number | null;
  lastAudioMs: number | null;
  /** The same, counting only audible audio: the service streams silence for the whole session. */
  firstVoicedMs: number | null;
  lastVoicedMs: number | null;
  silent: boolean;
}
const rows: Row[] = [];

for (const condition of CONDITIONS) {
  for (const c of CASES) {
    const { samples, rate } = readWav(`eval/audio/interp/${c.id}-${condition.file}.wav`);
    if (rate !== RATE) throw new Error(`${c.id}: expected 24 kHz, got ${rate}`);
    const to = c.lang === 'es' ? 'en' : 'es';
    let output = '';
    let input = '';
    const errors: string[] = [];
    const session = await TranslationSession.open({
      to,
      key,
      noiseReduction: condition.noise,
      onOutput: (d) => (output += d),
      onInput: (d) => (input += d),
      onError: (m) => errors.push(m),
    });
    const audio: Int16Array[] = [];
    let lastAudioAt = 0;
    let firstVoicedAt = 0;
    let lastVoicedAt = 0;
    const collecting = (async () => {
      for await (const pcm of session.audio()) {
        audio.push(pcm);
        const now = performance.now();
        lastAudioAt = now;
        let sum = 0;
        for (let k = 0; k < pcm.length; k++) sum += pcm[k]! * pcm[k]!;
        if (pcm.length && Math.sqrt(sum / pcm.length) > 600) {
          firstVoicedAt ||= now;
          lastVoicedAt = now;
        }
      }
    })();

    // Real time: 200 ms of audio every 200 ms, then 4 s of silence for the last words.
    const chunk = RATE / 5;
    const silence = new Int16Array(chunk);
    const t0 = performance.now();
    const total = samples.length + 4 * RATE;
    for (let i = 0, n = 0; i < total; i += chunk, n++) {
      session.append(i < samples.length ? samples.slice(i, i + chunk) : silence);
      const wait = t0 + (n + 1) * 200 - performance.now();
      if (wait > 0) await sleep(wait);
    }
    await session.close(8000);
    await collecting;

    const endAt = t0 + speechEnd(samples) * 1000;
    const verdict = compare(extract(c.text, c.lang), extract(output, to));
    const row: Row = {
      case: c.id,
      condition: condition.name,
      output: output.trim(),
      input: input.trim(),
      intact: verdict.blocking.length === 0 && output.trim().length > 0,
      blocking: verdict.blocking,
      firstAudioMs: session.firstAudioAt ? Math.round(session.firstAudioAt - endAt) : null,
      lastAudioMs: lastAudioAt ? Math.round(lastAudioAt - endAt) : null,
      firstVoicedMs: firstVoicedAt ? Math.round(firstVoicedAt - endAt) : null,
      lastVoicedMs: lastVoicedAt ? Math.round(lastVoicedAt - endAt) : null,
      silent: audio.length === 0,
    };
    rows.push(row);
    const pcm = new Int16Array(audio.reduce((n, a) => n + a.length, 0));
    let o = 0;
    for (const a of audio) (pcm.set(a, o), (o += a.length));
    if (pcm.length) writeWav(`eval/audio/interp/${c.id}-${condition.file}${condition.noise ? '-nr' : ''}-s2s.wav`, pcm, RATE);
    console.log(
      `${c.id} ${condition.name.padEnd(28)} ${row.intact ? 'ok   ' : 'WRONG'} speech starts ${String(row.firstVoicedMs ?? '-').padStart(6)} ms, ends ${String(row.lastVoicedMs ?? '-').padStart(6)} ms (stream ${row.firstAudioMs ?? '-'}..${row.lastAudioMs ?? '-'})  "${row.output}"${errors.length ? `  errors: ${errors.join(' | ')}` : ''}`,
    );
  }
}

const table = CONDITIONS.map(({ name }) => {
  const rs = rows.filter((r) => r.condition === name);
  const first = rs.map((r) => r.firstVoicedMs).filter((x): x is number => x !== null);
  const done = rs.map((r) => r.lastVoicedMs).filter((x): x is number => x !== null);
  return {
    condition: name,
    cases: rs.length,
    intact: rs.filter((r) => r.intact).length,
    wrong: rs.filter((r) => !r.intact && !r.silent).length,
    silent: rs.filter((r) => r.silent).length,
    speechStartsMedianMs: Math.round(median(first)),
    speechEndsMedianMs: Math.round(median(done)),
  };
});
console.table(table);
console.log(`saved ${saveResults('interp-s2s', { rows, table })}`);
process.exit(0);
