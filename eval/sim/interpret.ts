/**
 * Both sides of an interpreted call, synthesized: a Spanish caller and an English operator. Each side's
 * received audio is transcribed and checked for the other's words, numbers intact, and the delay from the
 * end of speech to the first translated audio the listener hears is measured.
 * Needs the interpreter worker running (`pnpm dev`). Talks to LiveKit only; no API, no call record.
 *   tsx --env-file=.env eval/sim/interpret.ts
 */
import { percentile } from '@desk/domain';
import { initializeLogger, stt as sttTypes } from '@livekit/agents';
import { makeSTT } from '../../apps/interpreter/src/models.ts';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, ParticipantKind, type RemoteParticipant, type RemoteTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { Audience } from '../../apps/interpreter/src/audience.ts';
import { synth } from '../models/synth.ts';

initializeLogger({ pretty: false, level: 'error' });
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const T = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failures++;
  console.log(`${T()} ${ok ? 'PASS' : 'FAIL'}  ${name}  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
};
async function until<T>(what: string, get: () => T | undefined, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = get();
    if (v !== undefined) return v;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** One side of the call: speaks synthesized lines, and hears (and transcribes) what the interpreter gives it. */
class Party {
  readonly room = new Room();
  readonly heard: Array<{ at: number; text: string }> = [];
  readonly audioStarts: number[] = [];
  lastAudioAt = 0;
  private source?: AudioSource;
  constructor(
    readonly name: string,
    private readonly voice: { voice: string; language: string },
    private readonly listenLanguage: string,
  ) {}

  async join(room: string, identity: string, kind?: 'sip') {
    const token = new AccessToken(key, secret, { identity, ttl: 900 });
    if (kind) token.kind = kind;
    token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
    this.room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, who: RemoteParticipant) => {
      if (track.kind === TrackKind.KIND_AUDIO && who.kind === ParticipantKind.AGENT) void this.listen(track).catch(() => {});
    });
    await this.room.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  }

  async publishMic(rate: number) {
    this.source = new AudioSource(rate, 1);
    await this.room.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', this.source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
  }

  private async listen(track: RemoteTrack) {
    const stt = makeSTT({ language: this.listenLanguage });
    const stream = stt.stream();
    void (async () => {
      for await (const ev of stream) {
        const text = ev.alternatives?.[0]?.text.trim();
        if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && text) {
          this.heard.push({ at: Date.now(), text });
          console.log(`${T()}   ${this.name} heard: "${text}"`);
        }
      }
    })().catch(() => {});
    for await (const frame of new AudioStream(track, { sampleRate: 16000, numChannels: 1 })) {
      stream.pushFrame(frame);
      let peak = 0;
      for (const s of frame.data) peak = Math.max(peak, Math.abs(s));
      if (peak > 800) {
        const now = Date.now();
        if (now - this.lastAudioAt > 600) this.audioStarts.push(now);
        this.lastAudioAt = now;
      }
    }
  }

  /** When the last line started being spoken. */
  startedAt = 0;
  /** Speaks a line in real time; returns when its last sample was sent. */
  async say(text: string): Promise<number> {
    const { samples, rate } = await synth('inworld/inworld-tts-2', this.voice.voice, this.voice.language, text);
    if (!this.source) await this.publishMic(rate);
    const n = rate / 100;
    this.startedAt = Date.now();
    const start = performance.now();
    for (let i = 0; i < samples.length; i += n) {
      const chunk = new Int16Array(n);
      chunk.set(samples.subarray(i, i + n));
      await this.source!.captureFrame(new AudioFrame(chunk, rate, 1, n));
      const wait = start + ((i + n) / rate) * 1000 - performance.now();
      if (wait > 0) await sleep(wait);
    }
    console.log(`${T()} ${this.name} said: "${text}"`);
    return Date.now();
  }

  heardSince(t: number): string {
    return this.heard.filter((h) => h.at > t).map((h) => h.text).join(' ');
  }
  async quiet(ms = 1500) {
    await until('quiet', () => (Date.now() - this.lastAudioAt > ms ? true : undefined), 25_000);
  }
}

// Not `call-`: the API sends an intake to any unregistered call room with a caller and no agent.
const roomName = `sim-interp-${Date.now().toString(36)}`;
const caller = new Party('caller', { voice: 'Diego', language: 'es' }, 'es');
const operator = new Party('operator', { voice: 'Ashley', language: 'en' }, 'en');
const rooms = new RoomServiceClient(http, key, secret);
const captions: Array<{ kind: string; text: string; speaker: string }> = [];
const metrics: Array<{ type: string; total?: number; voiced?: boolean }> = [];
const latencies: Record<string, number[]> = { 'caller->operator': [], 'operator->caller': [] };

try {
  await caller.join(roomName, 'sip_sim', 'sip');
  await operator.join(roomName, 'operator');
  const mine = Audience.lock(operator.room);
  const grant = () => mine.allow([...operator.room.remoteParticipants.values()].filter((p) => p.attributes.role === 'interpreter').map((p) => p.identity));
  operator.room.on(RoomEvent.ParticipantAttributesChanged, grant).on(RoomEvent.ParticipantConnected, grant);
  operator.room.on(RoomEvent.DataReceived, (payload, _p, _k, topic) => {
    if (topic === 'captions') captions.push(JSON.parse(new TextDecoder().decode(payload)));
    if (topic === 'metrics') metrics.push(JSON.parse(new TextDecoder().decode(payload)));
  });
  await new AgentDispatchClient(http, key, secret).createDispatch(roomName, process.env.INTERPRETER_AGENT_NAME ?? 'interpreter', { metadata: JSON.stringify({ language: 'es', ...(process.env.SIM_ENGINE ? { engine: process.env.SIM_ENGINE } : {}) }) });
  await until('the interpreter', () =>
    [...operator.room.remoteParticipants.values()].some((p) => p.attributes.role === 'interpreter' && p.trackPublications.size >= 2) ? true : undefined,
  );
  grant();
  await sleep(1500);
  console.log(`${T()} interpreter joined ${roomName}`);

  const exchanges: Array<{ from: Party; to: Party; line: string; expect: RegExp[]; dir: string }> = [
    { from: caller, to: operator, dir: 'caller->operator', line: 'Tomo metformina de quinientos miligramos dos veces al día y me siento mareada.', expect: [/metformin/i, /500|five hundred/i, /twice|two times/i, /dizz/i] },
    { from: operator, to: caller, dir: 'operator->caller', line: 'Please take one tablet of five hundred milligrams with food, and call us if the dizziness continues.', expect: [/quinientos|500/i, /tableta|pastilla|comprimido/i, /comida|alimento/i] },
    { from: caller, to: operator, dir: 'caller->operator', line: 'Gracias. ¿Puedo tomarla con jugo de naranja?', expect: [/orange juice/i] },
    // Pauses at commas (call bcaa7004 split this in three): the dose must travel with its medication.
    { from: caller, to: operator, dir: 'caller->operator', line: 'Tomo metformina, quinientos miligramos, dos veces al día.', expect: [/metformin/i, /500|five hundred/i, /twice|two times/i] },
  ];
  for (const x of exchanges) {
    const previousReplyEnded = x.to.lastAudioAt;
    const ended = await x.from.say(x.line);
    // The interpreter starts on a clause as soon as it is committed, often before the speaker finishes
    // the sentence. So: the first translated audio after this line began (and after the previous reply),
    // which can come before the speaker ends (a negative delay)...
    const firstAudio = await until(
      `${x.to.name} to hear the translation`,
      () => x.to.audioStarts.find((s) => s > Math.max(x.from.startedAt, previousReplyEnded + 100)),
      15_000,
    );
    latencies[x.dir]!.push(firstAudio - ended);
    // ...and then the whole reply: audio after the speaker finished, then a pause.
    await until('the rest of the reply', () => (x.to.lastAudioAt > ended ? true : undefined), 8_000).catch(() => {});
    await x.to.quiet(2500);
    // Everything heard since the line began: a first piece can be heard before the speaker finishes
    // ("I take metformin." while "quinientos miligramos" is still being said).
    const text = x.to.heardSince(Math.max(x.from.startedAt, previousReplyEnded));
    const missing = x.expect.filter((r) => !r.test(text));
    check(`${x.dir}: translated with the details intact`, missing.length === 0, missing.length ? `missing ${missing.join(' ')} in "${text}"` : text);
    const d = firstAudio - ended;
    check(`${x.dir}: end of speech to first translated audio`, d < 3000, d < 0 ? `started ${-d} ms before the speaker finished` : `${d} ms`);
    // Never the speaker's own voice back at them.
    await sleep(500);
  }
  if (process.env.SIM_ENGINE !== 's2s') {
    // The last caller line, with its comma pauses: kept whole, or at most split at the speech-to-text's own period.
    const sources = captions.filter((c) => c.speaker === 'caller' && c.kind === 'source').map((c) => c.text);
    const at = sources.findLastIndex((t) => /metformina/i.test(t));
    const pieces = at < 0 ? [] : sources.slice(at);
    // The wait for quiet never cuts at a comma (commit.ts). A piece ending in the recognizer's own period
    // is committed at once; that split is the endpointing's (docs/prd.md, L2), reported but not failed.
    // A cut is a piece ending on a comma with more of the sentence after it. The last piece may end on
    // one: the recognizer now and then closes a line with "día," rather than "día.", and nothing follows.
    check('a sentence is never cut at a comma pause', pieces.length > 0 && pieces.slice(0, -1).every((p) => !/,\s*$/.test(p)), pieces);
    console.log(`${T()} INFO  that sentence arrived ${pieces.length === 1 ? 'whole' : `in ${pieces.length} pieces, at the recognizer's periods`}`);
  }
  check('the operator received captions for both sides', captions.some((c) => c.speaker === 'caller' && c.kind === 'translation') && captions.some((c) => c.speaker === 'operator' && c.kind === 'source'), captions.length);
  if (process.env.SIM_ENGINE !== 's2s') {
    const stages = metrics.filter((m) => m.type === 'stages');
    check('the operator received stage timings for the latency panel', stages.length >= 3 && stages.every((m) => typeof m.total === 'number'), `${stages.length} sentences`);
    check('and the dose guard outcomes', metrics.some((m) => m.type === 'guard'), metrics.filter((m) => m.type === 'guard').length);
  }
  check('the caller never heard English', !/\b(the|please|take|with|and)\b/i.test(caller.heardSince(0)), caller.heardSince(0));
} catch (err) {
  failures++;
  console.error(err);
} finally {
  console.log(`latency ms: ${JSON.stringify(latencies)}`);
  // A distribution, not one number (docs/evals.md). Heard: from the end of a speaker's sentence to the
  // first translated audio at the other end, measured here at the listener. Server: the interpreter's
  // own stage total per sentence. With a handful of sentences per run, p95 is close to the maximum.
  const dist = (xs: number[]) => (xs.length ? { n: xs.length, p50: Math.round(percentile(xs, 50)!), p95: Math.round(percentile(xs, 95)!), max: Math.round(Math.max(...xs)) } : { n: 0 });
  // Negative means the first translated sentence began while the speaker was still talking (consecutive
  // interpreting of a multi-sentence turn): counted apart, not averaged in with real waits.
  console.log(
    `heard latency: ${Object.entries(latencies)
      .map(([dir, xs]) => `${dir} waited ${JSON.stringify(dist(xs.filter((x) => x >= 0)))}, began before the end ${xs.filter((x) => x < 0).length}`)
      .join('  ')}`,
  );
  console.log(`server stage total: ${JSON.stringify(dist(metrics.filter((m) => m.type === 'stages' && typeof m.total === 'number').map((m) => m.total!)))}`);
  await operator.room.disconnect().catch(() => {});
  await caller.room.disconnect().catch(() => {});
  await rooms.deleteRoom(roomName).catch(() => {});
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  await sleep(800);
  process.exit(failures ? 1 : 0);
}
