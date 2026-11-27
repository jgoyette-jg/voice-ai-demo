/**
 * Two people on one phone line: a patient and a family member on speakerphone. What survives Krisp
 * voice isolation, and can speech-to-text tell the two apart?
 *
 * The family member corrects a dose, so losing them or mixing up who said what is the dangerous case.
 * Played through the 8 kHz phone codec into a real room, near (same volume) and far (-8 dB), and
 * transcribed by three listeners at once: plain with diarization, Krisp with diarization, and plain
 * without diarization (for latency).
 *   tsx --env-file=.env eval/interp/diarize.ts
 */
import { inference, initializeLogger, stt as sttTypes } from '@livekit/agents';
import * as krisp from '@livekit/agents-plugin-krisp';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, type RemoteTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { readWav, saveResults, sleep, wer, writeWav } from '../models/common.ts';
import { synth } from '../models/synth.ts';

initializeLogger({ pretty: false, level: 'error' });
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const DIR = 'eval/audio/diarize';
mkdirSync(DIR, { recursive: true });

const PATIENT = { model: 'inworld/inworld-tts-2', voice: 'Diego' };
const DAUGHTER = { model: 'cartesia/sonic-3.6', voice: '5c5ad5e7-1020-476b-8b91-fdcbe9cc313c' };
const SCRIPT: Array<{ who: 'patient' | 'daughter'; text: string }> = [
  { who: 'patient', text: 'Tomo metformina de quinientos miligramos dos veces al día.' },
  { who: 'daughter', text: 'Mamá, son ochocientos cincuenta, no quinientos.' },
  { who: 'patient', text: 'Ah, sí, ochocientos cincuenta. Tienes razón.' },
  { who: 'daughter', text: 'Y también toma lisinopril de diez miligramos en la mañana.' },
];

/** Builds one speakerphone call: the lines in turn with short pauses, the family member at `gainDb`. */
async function build(name: string, gainDb: number): Promise<{ path: string; spans: Array<{ who: string; start: number; end: number }> }> {
  const rate = 24000;
  const parts: Int16Array[] = [];
  const spans: Array<{ who: string; start: number; end: number }> = [];
  let at = 0.5 * rate;
  parts.push(new Int16Array(at));
  for (const [i, line] of SCRIPT.entries()) {
    const v = line.who === 'patient' ? PATIENT : DAUGHTER;
    const raw = `${DIR}/line${i}.wav`;
    const { samples, rate: r } = await synth(v.model, v.voice, 'es', line.text);
    writeWav(raw, samples, r);
    const gain = line.who === 'daughter' ? gainDb : 0;
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-af', `volume=${gain}dB`, '-ar', String(rate), '-ac', '1', `${DIR}/line${i}-24k.wav`]);
    const clip = readWav(`${DIR}/line${i}-24k.wav`).samples;
    spans.push({ who: line.who, start: at / rate, end: (at + clip.length) / rate });
    parts.push(clip, new Int16Array(0.6 * rate));
    at += clip.length + 0.6 * rate;
  }
  const all = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  writeWav(`${DIR}/${name}-mix.wav`, all, rate);
  // Through the phone codec and back.
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', `${DIR}/${name}-mix.wav`, '-ar', '8000', '-c:a', 'pcm_mulaw', `${DIR}/${name}-ulaw.wav`]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', `${DIR}/${name}-ulaw.wav`, '-ar', String(rate), '-c:a', 'pcm_s16le', `${DIR}/${name}.wav`]);
  return { path: `${DIR}/${name}.wav`, spans };
}

const roomName = `sim-diarize-${Date.now().toString(36)}`;
async function join(identity: string, kind?: 'sip') {
  const t = new AccessToken(key, secret, { identity, ttl: 1800 });
  if (kind) t.kind = kind;
  t.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
  const r = new Room();
  await r.connect(url, await t.toJwt(), { autoSubscribe: true, dynacast: false });
  return r;
}

interface Final { text: string; speaker: string | null; endSec: number; arrived: number; words: Array<{ w: string; speaker: string | null; start: number }> }
class Listener {
  finals: Final[] = [];
  private stream?: ReturnType<inference.STT<any>['stream']>;
  private stt?: inference.STT<any>;
  private t0 = 0;
  constructor(readonly room: Room, readonly name: string, readonly withKrisp: boolean, readonly diarize: boolean) {
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (track.kind === TrackKind.KIND_AUDIO) void this.pump(track).catch((e: unknown) => console.error(name, e));
    });
  }
  private async pump(track: RemoteTrack) {
    const s = new AudioStream(track, { sampleRate: 16000, numChannels: 1, ...(this.withKrisp ? { noiseCancellation: krisp.voiceIsolationTelephony() } : {}) });
    for await (const f of s) {
      // Between conditions the stream is closed; frames then are silence, and dropping them is fine.
      try {
        this.stream?.pushFrame(f);
      } catch {}
    }
  }
  start() {
    this.finals = [];
    this.t0 = Date.now();
    this.stt = new inference.STT({ model: 'deepgram/nova-3', language: 'es', modelOptions: { ...(this.diarize ? { diarize: true } : {}) } });
    this.stream = this.stt.stream();
    const stream = this.stream;
    void (async () => {
      for await (const ev of stream) {
        const a = ev.alternatives?.[0];
        if (ev.type !== sttTypes.SpeechEventType.FINAL_TRANSCRIPT || !a?.text.trim()) continue;
        this.finals.push({
          text: a.text.trim(),
          speaker: a.speakerId ?? null,
          endSec: a.endTime,
          arrived: (Date.now() - this.t0) / 1000,
          words: (a.words ?? []).map((w) => ({ w: w.text, speaker: w.speakerId ?? null, start: w.startTime ?? 0 })),
        });
      }
    })().catch(() => {});
  }
  async stop() {
    const s = this.stream;
    this.stream = undefined;
    s?.endInput();
    await sleep(1000);
    await this.stt?.close().catch(() => {});
  }
}

let source: AudioSource | undefined;
async function play(phone: Room, path: string) {
  const { samples, rate } = readWav(path);
  if (!source) {
    source = new AudioSource(rate, 1);
    await phone.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
    await sleep(2000);
  }
  const n = rate / 100;
  const total = samples.length + rate * 2;
  const start = performance.now();
  for (let i = 0; i < total; i += n) {
    const frame = new Int16Array(n);
    if (i < samples.length) frame.set(samples.subarray(i, i + n));
    await source.captureFrame(new AudioFrame(frame, rate, 1, n));
    const wait = start + ((i + n) / rate) * 1000 - performance.now();
    if (wait > 0) await sleep(wait);
  }
}

/** Words heard during each line's time span, and which speaker labels they carried. */
function score(finals: Final[], spans: Array<{ who: string; start: number; end: number }>, startOffset: number) {
  const words = finals.flatMap((f) => f.words);
  return spans.map((s, i) => {
    const mine = words.filter((w) => w.start + startOffset >= s.start - 0.3 && w.start + startOffset < s.end + 0.3);
    const heard = mine.map((w) => w.w).join(' ');
    const labels = [...new Set(mine.map((w) => w.speaker ?? '-'))];
    return { line: i + 1, who: s.who, wer: +wer(SCRIPT[i]!.text, heard).toFixed(2), labels, heard };
  });
}

const results: Record<string, unknown> = {};
const phone = await join('sip_speakerphone', 'sip');
const listeners = [
  new Listener(await join('l-plain-diarize'), 'plain + diarize', false, true),
  new Listener(await join('l-krisp-diarize'), 'krisp + diarize', true, true),
  new Listener(await join('l-plain'), 'plain, no diarize', false, false),
];
await sleep(1500);
try {
  for (const [name, gain] of [['near', 0], ['far', -8]] as const) {
    const call = await build(name, gain);
    for (const l of listeners) l.start();
    await play(phone, call.path);
    for (const l of listeners) await l.stop();
    console.log(`\n=== ${name} (family member at ${gain} dB)`);
    const byListener: Record<string, unknown> = {};
    for (const l of listeners) {
      // Word times are from the start of this stream, which began 2 s of silence padding later... the
      // padding is before the call starts, so offset by the stream's first-audio lag: none here.
      const rows = score(l.finals, call.spans, 0);
      const labelsPerSpeaker = (who: string) => [...new Set(rows.filter((r) => r.who === who).flatMap((r) => r.labels))].join('/');
      const lateness = l.finals.map((f) => +(f.arrived - f.endSec).toFixed(2));
      console.log(`-- ${l.name}: patient labels ${labelsPerSpeaker('patient')}; family labels ${labelsPerSpeaker('daughter')}; final lag s ${JSON.stringify(lateness)}`);
      for (const r of rows) console.log(`   line ${r.line} ${r.who.padEnd(8)} wer ${String(Math.round(r.wer * 100)).padStart(3)}%  [${r.labels.join(',')}]  "${r.heard}"`);
      byListener[l.name] = { rows, finals: l.finals, lateness };
    }
    results[name] = byListener;
  }
} finally {
  await Promise.allSettled([phone.disconnect(), ...listeners.map((l) => l.room.disconnect())]);
  await new RoomServiceClient(url.replace(/^ws/, 'http'), key, secret).deleteRoom(roomName).catch(() => {});
}
console.log(`\nsaved ${saveResults('diarize', { script: SCRIPT, results })}`);
process.exit(0);
