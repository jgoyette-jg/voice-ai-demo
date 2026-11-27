/** Listening samples of the fastest text-to-speech voices, as heard on a phone and in full quality. */
import { execFileSync } from 'node:child_process';
import { writeWav } from './common.ts';
import { synth } from './synth.ts';

const LINES = {
  en: 'Thanks for calling Riverside Clinic. Para español, hable en español. How can I help you today?',
  es: 'Gracias por llamar a la Clínica Riverside. ¿En qué le puedo ayudar hoy?',
};
const VOICES: Array<{ name: string; model: string; en?: string; es?: string }> = [
  { name: 'inworld-tts-2-flash', model: 'inworld/inworld-tts-2-flash', en: 'Ashley', es: 'Diego' },
  { name: 'assemblyai-tts-1', model: 'assemblyai/assemblyai-tts-1', en: '', es: '' },
  { name: 'inworld-tts-2', model: 'inworld/inworld-tts-2', en: 'Ashley', es: 'Diego' },
  { name: 'rime-mistv3', model: 'rime/mistv3', en: 'astra' },
  { name: 'cartesia-sonic-3.6', model: 'cartesia/sonic-3.6', en: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc', es: '5c5ad5e7-1020-476b-8b91-fdcbe9cc313c' },
];

for (const v of VOICES) {
  for (const lang of ['en', 'es'] as const) {
    const voice = v[lang];
    if (voice === undefined) continue;
    const { samples, rate, ttfbMs } = await synth(v.model, voice, lang, LINES[lang]);
    const base = `eval/audio/samples/${v.name}-${lang}`;
    writeWav(`${base}.wav`, samples, rate);
    // The same audio through a phone line's codec, which is what a caller actually hears.
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', `${base}.wav`, '-ar', '8000', '-c:a', 'pcm_mulaw', `${base}-phone.wav`]);
    console.log(`${base}.wav  first audio ${ttfbMs.toFixed(0)} ms`);
  }
}
process.exit(0);
