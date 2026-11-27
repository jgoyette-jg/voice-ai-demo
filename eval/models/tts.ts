/**
 * Time to first audio for each text-to-speech candidate, English and Spanish, measured from this
 * machine. Also writes the phone-quality test phrases used by the speech-to-text benchmark.
 *   tsx --env-file=.env eval/models/tts.ts            # benchmark
 *   tsx --env-file=.env eval/models/tts.ts --phrases  # also make eval/audio/*.wav
 */
import { execFileSync } from 'node:child_process';
import { median, PHRASES, pool, saveResults, writeWav } from './common.ts';
import { synth } from './synth.ts';

const TEXT = {
  en: "Thanks for calling. Can you tell me why you're calling today?",
  es: 'Gracias por llamar. ¿Me puede decir el motivo de su llamada?',
};

/** model, voice per language (null = not offered for that language), language code to pass. */
const CANDIDATES: Array<{ model: string; en: string | null; es: string | null; lang?: { en: string; es: string } }> = [
  { model: 'cartesia/sonic-3.6', en: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc', es: '5c5ad5e7-1020-476b-8b91-fdcbe9cc313c' },
  { model: 'cartesia/sonic-3', en: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc', es: '5c5ad5e7-1020-476b-8b91-fdcbe9cc313c' },
  { model: 'inworld/inworld-tts-2-flash', en: 'Ashley', es: 'Diego' },
  { model: 'inworld/inworld-tts-2', en: 'Ashley', es: 'Diego' },
  { model: 'deepgram/aura-2', en: 'athena', es: null },
  { model: 'deepgram/flux-tts', en: 'athena', es: null },
  { model: 'rime/mistv3', en: 'astra', es: null },
  { model: 'rime/coda', en: 'astra', es: null },
  { model: 'gradium/default', en: '4SZHfMpw-p46Ywgs', es: 'iTQW2xFICXk8riV4' },
  { model: 'fishaudio/s2.1-pro', en: '9a9cf47702da476aa4629e2506d4a857', es: '9a9cf47702da476aa4629e2506d4a857' },
  { model: 'xai/tts-1', en: 'ara', es: 'ara', lang: { en: 'en', es: 'es-MX' } },
  { model: 'assemblyai/assemblyai-tts-1', en: '', es: '' },
  { model: 'google/gemini-3.8-flash-lite-tts', en: '', es: '' },
];

interface Run {
  model: string;
  lang: 'en' | 'es';
  ttfbMs?: number;
  totalMs?: number;
  audioMs?: number;
  error?: string;
}

if (process.argv.includes('--phrases')) {
  // Two voices per language from two providers, so no one voice decides the result.
  const voiceFor = (i: number, lang: 'en' | 'es') =>
    i % 2 === 0
      ? { model: 'cartesia/sonic-3.6', voice: lang === 'en' ? CANDIDATES[0]!.en! : CANDIDATES[0]!.es! }
      : { model: 'inworld/inworld-tts-2', voice: lang === 'en' ? 'Ashley' : 'Diego' };
  for (const [i, ph] of PHRASES.entries()) {
    const { model, voice } = voiceFor(i, ph.lang);
    const { samples, rate } = await synth(model, voice, ph.lang, ph.text);
    const clean = `eval/audio/${ph.id}-clean.wav`;
    writeWav(clean, samples, rate);
    // What a phone call delivers: G.711 mu-law at 8 kHz, as Twilio sends it, then back to 16 kHz PCM.
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', clean, '-ar', '8000', '-ac', '1', '-c:a', 'pcm_mulaw', `eval/audio/${ph.id}-ulaw.wav`]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', `eval/audio/${ph.id}-ulaw.wav`, '-ar', '16000', '-c:a', 'pcm_s16le', `eval/audio/${ph.id}-phone.wav`]);
    console.log(`made ${ph.id} with ${model}`);
  }
}

const RUNS = 4; // the first is cold and reported separately
const jobs = CANDIDATES.flatMap((c) =>
  (['en', 'es'] as const).flatMap((lang) => (c[lang] === null ? [] : [{ c, lang }])),
);
const results = await pool(jobs, 3, async ({ c, lang }) => {
  const runs: Run[] = [];
  for (let i = 0; i < RUNS; i++) {
    try {
      const r = await synth(c.model, c[lang]!, c.lang?.[lang] ?? lang, TEXT[lang]);
      runs.push({ model: c.model, lang, ttfbMs: r.ttfbMs, totalMs: r.totalMs, audioMs: r.audioMs });
    } catch (err) {
      runs.push({ model: c.model, lang, error: (err as Error).message.slice(0, 160) });
      break;
    }
  }
  const ok = runs.filter((r) => r.ttfbMs !== undefined);
  const warm = ok.slice(1).map((r) => r.ttfbMs!);
  const row = {
    model: c.model,
    lang,
    coldMs: ok[0]?.ttfbMs,
    warmMedianMs: median(warm),
    warmMaxMs: Math.max(...warm),
    realtimeFactor: ok.length ? median(ok.map((r) => r.totalMs! / r.audioMs!)) : undefined,
    error: runs.find((r) => r.error)?.error,
  };
  console.log(`${row.model.padEnd(34)} ${lang}  cold ${row.coldMs?.toFixed(0) ?? '-'} ms  warm median ${row.warmMedianMs.toFixed(0)} ms  ${row.error ?? ''}`);
  return row;
});
console.log(`saved ${saveResults('tts', { text: TEXT, runs: RUNS, results })}`);
process.exit(0);
