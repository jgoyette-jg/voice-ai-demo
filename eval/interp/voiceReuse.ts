/**
 * L3 (docs/prd.md), measured on the voice alone: time from a sentence's text to its first audio, with
 * a new voice object per sentence (as the interpreter did: each opens its own connection to the
 * provider) against one voice object kept for the call. Same sentences, same voice, alternating order.
 *
 *   tsx --env-file=.env eval/interp/voiceReuse.ts [rounds=4]
 */
import { initializeLogger, type tts as ttsTypes } from '@livekit/agents';
import { BUILT_IN, inLang } from '@desk/packs';
import type { Lang } from '@desk/domain';
import { makeTTS } from '../../apps/interpreter/src/models.ts';

initializeLogger({ pretty: false, level: 'error' });
const ROUNDS = Number(process.argv[2] ?? 4);
const pack = BUILT_IN.clinic!;
const make = (l: Lang) => makeTTS({ language: l, voice: inLang(pack, pack.voices, l) }).tts;

const LINES: Array<{ to: Lang; text: string }> = [
  { to: 'es', text: 'El doctor puede verle el jueves por la mañana.' },
  { to: 'es', text: 'Por favor traiga su tarjeta del seguro.' },
  { to: 'es', text: 'Tome quinientos miligramos dos veces al día con comida.' },
  { to: 'en', text: 'I have had a headache since yesterday afternoon.' },
  { to: 'en', text: 'I take metformin, eight hundred fifty milligrams.' },
  { to: 'en', text: 'I am not sure whether to stop the pill.' },
];

/** Text in, first audio frame out, on the given voice object. */
async function firstAudio(t: ttsTypes.TTS, text: string): Promise<number> {
  const s = t.stream();
  const t0 = performance.now();
  s.pushText(text);
  s.flush();
  s.endInput();
  let first = Number.NaN;
  for await (const ev of s) {
    if (typeof ev === 'symbol') continue;
    if (Number.isNaN(first)) first = performance.now() - t0;
  }
  return first;
}

const kept = new Map<Lang, ttsTypes.TTS>();
const res: Record<'fresh' | 'kept', number[]> = { fresh: [], kept: [] };
// One warm-up each way, not counted: the first connection of the process pays DNS and TLS setup.
for (const l of ['es', 'en'] as Lang[]) {
  kept.set(l, make(l));
  await firstAudio(kept.get(l)!, 'Hola.');
  const w = make(l);
  await firstAudio(w, 'Hola.');
  await w.close();
}
for (let r = 0; r < ROUNDS; r++) {
  for (const line of LINES) {
    for (const mode of r % 2 ? (['kept', 'fresh'] as const) : (['fresh', 'kept'] as const)) {
      let ms: number;
      if (mode === 'fresh') {
        const t = make(line.to);
        ms = await firstAudio(t, line.text);
        await t.close();
      } else {
        ms = await firstAudio(kept.get(line.to)!, line.text);
      }
      res[mode].push(ms);
      console.log(`  ${mode.padEnd(5)} ${String(Math.round(ms)).padStart(5)} ms  ${line.text}`);
    }
  }
}
const q = (xs: number[], p: number) => Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!);
console.log(`\ntext to first audio, n=${res.fresh.length} each:`);
for (const m of ['fresh', 'kept'] as const) console.log(`  ${m === 'fresh' ? 'new voice per sentence' : 'one voice kept       '}: p50 ${q(res[m], 0.5)} ms, p90 ${q(res[m], 0.9)} ms`);
console.log(`  saved at the median: ${q(res.fresh, 0.5) - q(res.kept, 0.5)} ms`);
for (const t of kept.values()) await t.close();
process.exit(0);
