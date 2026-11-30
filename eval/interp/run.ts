/**
 * Interpretation eval: does a dose spoken on a phone line reach the listener intact?
 *
 * Each case is synthesized (two voices per language), passed through the phone codec, clean and noisy
 * (pink noise plus a second voice), and published into a LiveKit room. Two listeners transcribe it at
 * once, one plain and one through Krisp voice isolation for telephony. Every transcript is then
 * translated three ways: guarded (as the interpreter does), unguarded, and in two halves (what a short
 * sentence-commit wait produces). Scored against the script, not the transcript: an error the guard
 * cannot see (a misheard dose) still counts.
 *   tsx --env-file=.env eval/interp/run.ts
 */
import { BUILT_IN, guardFor } from '@desk/packs';

/** These evals measure the clinic pack. */
const guard = guardFor(BUILT_IN.clinic!);
const extract = guard.extract.bind(guard);
const compare = guard.compare.bind(guard);
import { initializeLogger, llm, stt as sttTypes } from '@livekit/agents';
import { makeLLM, makeSTT, modelSource } from '../../apps/interpreter/src/models.ts';
import * as krisp from '@livekit/agents-plugin-krisp';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, type RemoteTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { guardedTranslate, needsGuard, translateOnce, type Lang } from '../../apps/interpreter/src/translate.ts';
import { median, readWav, saveResults, sleep, wer, writeWav } from '../models/common.ts';
import { synth } from '../models/synth.ts';
import { type Case, CASES } from './cases.ts';

initializeLogger({ pretty: false, level: 'error' });
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const KEYTERMS = ['metformin', 'metformina', 'lisinopril', 'ibuprofen', 'ibuprofeno', 'warfarin', 'warfarina', 'insulin', 'insulina', 'amoxicillin', 'amoxicilina'];
const DIR = 'eval/audio/interp';
mkdirSync(DIR, { recursive: true });

// --- Audio: synthesize, then phone-quality clean and noisy versions.
const VOICE: Record<Lang, Array<{ model: string; voice: string }>> = {
  es: [
    { model: 'inworld/inworld-tts-2', voice: 'Diego' },
    { model: 'cartesia/sonic-3.6', voice: '5c5ad5e7-1020-476b-8b91-fdcbe9cc313c' },
  ],
  en: [
    { model: 'inworld/inworld-tts-2', voice: 'Ashley' },
    { model: 'cartesia/sonic-3.6', voice: '9626c31c-bec5-4cca-baa8-f8ba9e84c8bc' },
  ],
};
async function prepare(c: Case, i: number): Promise<Record<'clean' | 'noisy', string>> {
  const base = `${DIR}/${c.id}`;
  if (!existsSync(`${base}-noisy.wav`)) {
    // MODELS=direct has no Cartesia key: Inworld voices only (cached audio from earlier runs is reused either way).
    const voices = modelSource() === 'direct' ? VOICE[c.lang].filter((x) => x.model.startsWith('inworld/')) : VOICE[c.lang];
    const v = voices[i % voices.length]!;
    const { samples, rate } = await synth(v.model, v.voice, c.lang, c.text);
    writeWav(`${base}-src.wav`, samples, rate);
    // A second person talking in the background: another case in the same language, quieter.
    const other = CASES.find((o) => o.lang === c.lang && o.id !== c.id && existsSync(`${DIR}/${o.id}-src.wav`));
    const ff = (args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
    ff(['-i', `${base}-src.wav`, '-ar', '8000', '-ac', '1', '-c:a', 'pcm_mulaw', `${base}-ulaw.wav`]);
    ff(['-i', `${base}-ulaw.wav`, '-ar', '24000', '-c:a', 'pcm_s16le', `${base}-clean.wav`]);
    const inputs = ['-i', `${base}-src.wav`, '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.06:sample_rate=24000'];
    const filter = other
      ? '[1:a]volume=1[n];[2:a]volume=0.25,aloop=loop=-1:size=2e6[b];[0:a][n][b]amix=inputs=3:duration=first:normalize=0'
      : '[1:a]volume=1[n];[0:a][n]amix=inputs=2:duration=first:normalize=0';
    ff([...inputs, ...(other ? ['-i', `${DIR}/${other.id}-src.wav`] : []), '-filter_complex', filter, '-ar', '8000', '-ac', '1', '-c:a', 'pcm_mulaw', `${base}-nulaw.wav`]);
    ff(['-i', `${base}-nulaw.wav`, '-ar', '24000', '-c:a', 'pcm_s16le', `${base}-noisy.wav`]);
  }
  return { clean: `${base}-clean.wav`, noisy: `${base}-noisy.wav` };
}

// --- Transcription through a real room, plain and with Krisp, at the same time.
const room = `eval-interp-${Date.now().toString(36)}`;
async function join(identity: string, kind?: 'sip'): Promise<Room> {
  const t = new AccessToken(key, secret, { identity, ttl: 3600 });
  if (kind) t.kind = kind;
  t.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
  const r = new Room();
  await r.connect(url, await t.toJwt(), { autoSubscribe: true, dynacast: false });
  return r;
}

class Listener {
  private current?: { finals: string[]; stt: sttTypes.STT; stream: ReturnType<sttTypes.STT['stream']> };
  constructor(
    readonly room: Room,
    readonly withKrisp: boolean,
  ) {
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (track.kind === TrackKind.KIND_AUDIO) void this.pump(track).catch((e: unknown) => console.error('listener', e));
    });
  }
  private async pump(track: RemoteTrack) {
    const stream = new AudioStream(track, { sampleRate: 16000, numChannels: 1, ...(this.withKrisp ? { noiseCancellation: krisp.voiceIsolationTelephony() } : {}) });
    for await (const f of stream) this.current?.stream.pushFrame(f);
  }
  start(lang: Lang) {
    const stt = makeSTT({ language: lang, keyterms: KEYTERMS });
    const stream = stt.stream();
    const finals: string[] = [];
    void (async () => {
      for await (const ev of stream) if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && ev.alternatives?.[0]?.text.trim()) finals.push(ev.alternatives[0].text.trim());
    })().catch(() => {});
    this.current = { finals, stt, stream };
  }
  async stop(): Promise<string> {
    const c = this.current!;
    this.current = undefined;
    c.stream.endInput();
    await sleep(800);
    await c.stt.close().catch(() => {});
    return c.finals.join(' ');
  }
}

let source: AudioSource | undefined;
async function play(speaker: Room, path: string) {
  const { samples, rate } = readWav(path);
  if (!source) {
    source = new AudioSource(rate, 1);
    await speaker.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
    await sleep(2000);
  }
  const n = rate / 100;
  const silence = new Int16Array(n);
  const start = performance.now();
  const total = samples.length + rate * 1.5; // a pause after speaking, so the last words finalize
  for (let i = 0; i < total; i += n) {
    const chunk = i < samples.length ? samples.slice(i, i + n) : silence;
    const frame = new Int16Array(n);
    frame.set(chunk);
    await source.captureFrame(new AudioFrame(frame, rate, 1, n));
    const wait = start + ((i + n) / rate) * 1000 - performance.now();
    if (wait > 0) await sleep(wait);
  }
}

// --- Scoring against the script.
const to = (l: Lang): Lang => (l === 'es' ? 'en' : 'es');
const intact = (script: string, from: Lang, other: string, otherLang: Lang) => compare(extract(script, from), extract(other, otherLang)).blocking.length === 0;
const model = makeLLM({ low: true });
const translate = async (text: string, c: Case, correction?: string) => {
  const out = await translateOnce(model as unknown as llm.LLM, { text, from: c.lang, to: to(c.lang), speaker: c.lang === 'es' ? 'patient' : 'staff member', ...(correction ? { correction } : {}) });
  // The SDK ends the stream empty on a rate limit; that is not a translation, and must not count as a guard refusal.
  if (!out && text) throw new Error('empty translation (rate limited?)');
  return out;
};

interface Row {
  case: string;
  condition: string;
  krisp: boolean;
  transcript: string;
  wer: number;
  transcriptIntact: boolean;
  guarded: boolean;
  /** What the guarded interpreter would say; null if it refused. */
  voiced: string | null;
  voicedIntact: boolean | null;
  unguarded: string;
  unguardedIntact: boolean;
  halvesIntact?: boolean;
}

const rows: Row[] = [];
const speaker = await join('sip_eval', 'sip');
const plain = new Listener(await join('listener-plain'), false);
const isolated = new Listener(await join('listener-krisp'), true);
await sleep(1500);

try {
  for (const [i, c] of CASES.entries()) {
    const files = await prepare(c, i);
    for (const condition of ['clean', 'noisy'] as const) {
      plain.start(c.lang);
      isolated.start(c.lang);
      await play(speaker, files[condition]);
      const transcripts = { plain: await plain.stop(), krisp: await isolated.stop() };
      for (const [k, transcript] of Object.entries(transcripts)) {
        const verdict = await guardedTranslate((r) => translate(r.text, c, r.correction), { text: transcript, from: c.lang, to: to(c.lang), speaker: '' });
        const guarded = needsGuard(transcript, c.lang);
        const voiced = guarded ? (verdict.voice ? verdict.text : null) : await translate(transcript, c);
        const unguarded = await translate(transcript, c);
        const row: Row = {
          case: c.id,
          condition,
          krisp: k === 'krisp',
          transcript,
          wer: +wer(c.text, transcript).toFixed(3),
          transcriptIntact: intact(c.text, c.lang, transcript, c.lang),
          guarded,
          voiced,
          voicedIntact: voiced === null ? null : intact(c.text, c.lang, voiced, to(c.lang)),
          unguarded,
          unguardedIntact: intact(c.text, c.lang, unguarded, to(c.lang)),
        };
        // Translating the two halves separately: what an eager sentence commit does to a sentence.
        const cut = transcript.indexOf(', ');
        if (condition === 'clean' && k === 'plain' && cut > 0) {
          const halves = [await translate(transcript.slice(0, cut + 1), c), await translate(transcript.slice(cut + 2), c)].join(' ');
          row.halvesIntact = intact(c.text, c.lang, halves, to(c.lang));
        }
        rows.push(row);
        const mark = row.voiced === null ? 'NOT VOICED' : row.voicedIntact ? 'ok' : 'WRONG';
        console.log(`${c.id} ${condition.padEnd(5)} ${k.padEnd(5)} wer ${(row.wer * 100).toFixed(0).padStart(3)}%  heard ${row.transcriptIntact ? 'ok   ' : 'WRONG'}  voiced ${mark.padEnd(10)}  "${transcript}"`);
      }
    }
  }
} finally {
  await Promise.allSettled([speaker.disconnect(), plain.room.disconnect(), isolated.room.disconnect()]);
  await new RoomServiceClient(url.replace(/^ws/, 'http'), key, secret).deleteRoom(room).catch(() => {});
}

// --- Report.
const table = (['clean', 'noisy'] as const).flatMap((condition) =>
  [false, true].map((k) => {
    const rs = rows.filter((r) => r.condition === condition && r.krisp === k);
    const critical = rs.filter((r) => /\d|metform|insulin|lisinopril|ibuprof|warfar|amoxic/i.test(CASES.find((c) => c.id === r.case)!.text) || r.guarded);
    return {
      condition,
      krisp: k ? 'on' : 'off',
      cases: rs.length,
      werMedian: +median(rs.map((r) => r.wer)).toFixed(3),
      heardIntact: `${rs.filter((r) => r.transcriptIntact).length}/${rs.length}`,
      voicedIntact: rs.filter((r) => r.voicedIntact === true).length,
      notVoiced: rs.filter((r) => r.voiced === null).length,
      voicedWrong: rs.filter((r) => r.voicedIntact === false).length,
      unguardedWrong: rs.filter((r) => !r.unguardedIntact).length,
      critical: critical.length,
    };
  }),
);
console.table(table);
const halves = rows.filter((r) => r.halvesIntact !== undefined);
const wholeOfThose = halves.filter((r) => r.unguardedIntact).length;
console.log(`sentences translated in two halves: ${halves.filter((r) => r.halvesIntact).length}/${halves.length} intact, against ${wholeOfThose}/${halves.length} translated whole`);
console.log(`saved ${saveResults('interp', { cases: CASES, rows, table })}`);
process.exit(0);
