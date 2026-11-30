/**
 * Interpreter handover and crash recovery, measured on a live two-sided interpreted call.
 *
 *   1. A call goes live through the API (registered, offered, claimed), interpreter attempt 1.
 *   2. A Spanish caller and an English operator alternate lines. While the caller is mid-sentence, the
 *      worker running the interpreter is drained: a standby joins on the other worker, attempt 1
 *      finishes translating, hands over at the pause and leaves.
 *   3. The new interpreter's process is killed outright; the reconciler replaces it.
 * Checks: every line is heard translated exactly once, the old interpreter leaves (or is evicted), and
 * the times of each step.
 *
 * Needs `pnpm dev` with FAULT_INJECTION=1. Starts a second interpreter worker itself, and stops it.
 *   tsx --env-file=.env eval/sim/handover.ts
 */
import { initializeLogger, stt as sttTypes } from '@livekit/agents';
import { makeSTT } from '../../apps/interpreter/src/models.ts';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, ParticipantKind, type RemoteTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { execFileSync, spawn } from 'node:child_process';
import { Audience } from '../../apps/interpreter/src/audience.ts';
import { synth } from '../models/synth.ts';
import { signIn } from './session.ts';

initializeLogger({ pretty: false, level: 'error' });
const API = process.env.API_URL!;
// The desk's /api is per org (docs/decisions.md, 21): this signs in through Descope with the access key, and claims as that key.
await signIn();
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
const internal = { 'content-type': 'application/json', 'x-internal-token': process.env.INTERNAL_TOKEN! };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const T = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failures++;
  console.log(`${T()} ${ok ? 'PASS' : 'FAIL'}  ${name}  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
};
async function until<V>(what: string, get: () => Promise<V | undefined> | V | undefined, ms = 30_000): Promise<V> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await get();
    if (v !== undefined) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const post = (path: string, body: object, headers: Record<string, string> = internal) =>
  fetch(`${API}${path}`, { method: 'POST', headers, body: JSON.stringify(body) }).then(async (r) => {
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return r.json();
  });
interface Call { id: string; state: string; bridgeAttempt: number; pendingAttempt?: number | null }
const callNow = async (id: string) => ((await (await fetch(`${API}/api/calls`)).json()) as Call[]).find((c) => c.id === id);

/** One side of the call. */
class Party {
  readonly room = new Room();
  readonly heard: Array<{ at: number; text: string }> = [];
  readonly audioStarts: number[] = [];
  lastAudioAt = 0;
  private source?: AudioSource;
  private rate = 0;
  constructor(
    readonly name: string,
    private readonly voice: { voice: string; language: string },
    private readonly listenLanguage: string,
  ) {}
  async join(room: string, identity: string, kind?: 'sip') {
    const token = new AccessToken(key, secret, { identity, ttl: 900 });
    if (kind) token.kind = kind;
    token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
    this.room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _p, who) => {
      if (track.kind === TrackKind.KIND_AUDIO && who.kind === ParticipantKind.AGENT) void this.listen(track).catch(() => {});
    });
    await this.room.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  }
  private stt?: ReturnType<sttTypes.STT['stream']>;
  /** One transcriber per party, fed by whichever interpreter is speaking: across a handover too. */
  private transcriber() {
    if (this.stt) return this.stt;
    const stream = makeSTT({ language: this.listenLanguage }).stream();
    void (async () => {
      for await (const ev of stream) {
        const text = ev.alternatives?.[0]?.text.trim();
        if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && text) {
          this.heard.push({ at: Date.now(), text });
          console.log(`${T()}   ${this.name} heard: "${text}"`);
        }
      }
    })().catch(() => {});
    return (this.stt = stream);
  }
  private async listen(track: RemoteTrack) {
    const stream = this.transcriber();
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
  /** Speaks a line in real time; `onHalf` fires halfway through it. Returns when the last sample was sent. */
  async say(text: string, onHalf?: () => void): Promise<number> {
    const { samples, rate } = await synth('inworld/inworld-tts-2', this.voice.voice, this.voice.language, text);
    if (!this.source) {
      this.rate = rate;
      this.source = new AudioSource(rate, 1);
      await this.room.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', this.source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
      await sleep(500);
    }
    if (rate !== this.rate) throw new Error('voice rate changed');
    const n = rate / 100;
    const start = performance.now();
    let halfDone = false;
    for (let i = 0; i < samples.length; i += n) {
      if (!halfDone && i > samples.length / 2) {
        halfDone = true;
        onHalf?.();
      }
      const chunk = new Int16Array(n);
      chunk.set(samples.subarray(i, i + n));
      await this.source.captureFrame(new AudioFrame(chunk, rate, 1, n));
      const wait = start + ((i + n) / rate) * 1000 - performance.now();
      if (wait > 0) await sleep(wait);
    }
    console.log(`${T()} ${this.name} said: "${text}"`);
    return Date.now();
  }
  heardBetween(a: number, b = Infinity) {
    return this.heard.filter((h) => h.at > a && h.at <= b).map((h) => h.text).join(' ');
  }
  /** Waits for a reply that starts after `since`, then for it to end. */
  async quiet(since: number, ms = 1800, max = 25_000) {
    await until('a reply', () => (this.audioStarts.some((s) => s > since - 300) ? true : undefined), 12_000).catch(() => {});
    await until('quiet', () => (Date.now() - this.lastAudioAt > ms ? true : undefined), max);
  }
}

// Each line has one word that must be heard exactly once on the other side: a lost line or a line
// interpreted twice (two interpreters at once) shows up as a count other than one.
const LINES: Array<{ from: 'caller' | 'operator'; text: string; mark: RegExp }> = [
  { from: 'caller', text: 'Buenas tardes, llamo por mi receta de metformina.', mark: /metformin/gi },
  { from: 'operator', text: 'Of course. What dose are you taking now?', mark: /dosis/gi },
  // The drain lands halfway through this one.
  { from: 'caller', text: 'Tomo quinientos miligramos con el desayuno y otra pastilla con la cena.', mark: /dinner|supper/gi },
  { from: 'operator', text: 'Thank you. Do you have any stomach pain?', mark: /estómago|estomago/gi },
  { from: 'caller', text: 'No, pero a veces me siento cansada por la tarde.', mark: /tired/gi },
  { from: 'operator', text: 'I will ask the nurse to call you tomorrow morning.', mark: /enfermera/gi },
];

const roomName = `call-handover-${Date.now().toString(36)}`;
const caller = new Party('caller', { voice: 'Diego', language: 'es' }, 'es');
const operator = new Party('operator', { voice: 'Ashley', language: 'en' }, 'en');
const lk = new RoomServiceClient(http, key, secret);
const captionsFrom = new Map<string, number>(); // interpreter attempt -> captions received
let second: ReturnType<typeof spawn> | undefined;
const stamps: Record<string, number> = {};

function interpreters(): Array<{ identity: string; attempt: number; pid?: number }> {
  return [...operator.room.remoteParticipants.values()]
    .filter((p) => p.attributes.role === 'interpreter')
    .map((p) => ({ identity: p.identity, attempt: Number(p.attributes.attempt), pid: p.attributes['test.pid'] ? Number(p.attributes['test.pid']) : undefined }));
}

try {
  // A second interpreter worker, so a drained one has somewhere to hand over to.
  second = spawn(process.execPath, ['--import', 'tsx', 'apps/interpreter/src/worker.ts', 'start'], {
    env: { ...process.env, INTERPRETER_PORT: '8093' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const secondLog: string[] = [];
  let registered = false;
  second.stdout?.on('data', (d: Buffer) => {
    const text = d.toString();
    if (/admission by CPU/.test(text)) registered = true;
    secondLog.push(...text.split('\n').filter((l) => /interpreter \d|draining|refused/.test(l)));
  });
  // Registered, then time for its pre-started job processes to load: a job sent to a worker whose
  // processes are still loading waits for one.
  await until('the second worker to register', () => (registered ? true : undefined), 60_000);
  await sleep(10_000);

  // --- A live call through the API.
  const { id } = (await post('/internal/calls', { room: roomName })) as { id: string };
  await post(`/internal/calls/${id}/events`, { eventId: 'ai-joined', type: 'ai_joined' });
  await post(`/internal/calls/${id}/events`, {
    eventId: 'person-requested',
    type: 'person_requested',
    brief: { reason: 'Prescription refill', language: 'es', facts: [], openQuestions: [] },
  });
  await caller.join(roomName, 'sip_handover', 'sip');
  await operator.join(roomName, 'operator');
  const mine = Audience.lock(operator.room);
  const grant = () => mine.allow(interpreters().map((i) => i.identity));
  operator.room.on(RoomEvent.ParticipantAttributesChanged, grant).on(RoomEvent.ParticipantConnected, grant);
  operator.room.on(RoomEvent.DataReceived, (_payload, who, _k, topic) => {
    if (topic !== 'captions' || !who) return;
    const a = who.attributes.attempt ?? '?';
    captionsFrom.set(a, (captionsFrom.get(a) ?? 0) + 1);
  });
  await post(`/api/calls/${id}/claim`, { operatorId: 'sim-operator' }, { 'content-type': 'application/json' });
  await until('the call to go live', async () => ((await callNow(id))?.state === 'live' ? true : undefined), 30_000);
  grant();
  await sleep(1500);
  console.log(`${T()} live on interpreter 1 in ${roomName}`);

  // --- The conversation, with a drain halfway through line 3.
  const spoken: Array<{ line: (typeof LINES)[number]; ended: number }> = [];
  for (const [i, line] of LINES.entries()) {
    const from = line.from === 'caller' ? caller : operator;
    const to = line.from === 'caller' ? operator : caller;
    const onHalf =
      i === 2
        ? () => {
            stamps.drain = Date.now();
            void (async () => {
              const r = (await (await fetch(`${API}/internal/calls/${id}/interpreter`, { headers: internal })).json()) as { workerId?: string };
              await post(`/internal/workers/${encodeURIComponent(r.workerId!)}/drain`, {});
              console.log(`${T()} >>> drained worker ${r.workerId} while the caller was mid-sentence`);
            })();
          }
        : undefined;
    const ended = await from.say(line.text, onHalf);
    spoken.push({ line, ended });
    await to.quiet(ended);
    await sleep(600);
  }

  // Handover timeline, from the API's view.
  const after = await callNow(id);
  check('the call is live on interpreter 2 after the drain', after?.state === 'live' && after.bridgeAttempt === 2, after);
  const present = interpreters();
  check('the old interpreter has left the room', !present.some((p) => p.attempt === 1), present);

  // Every line heard translated exactly once.
  for (const [i, s] of spoken.entries()) {
    const listener = s.line.from === 'caller' ? operator : caller;
    const all = listener.heardBetween(0);
    const count = (all.match(s.line.mark) ?? []).length;
    const near = listener.heardBetween(s.ended - 4000, s.ended + 9000);
    check(`line ${i + 1} (${s.line.from}) heard translated exactly once${i === 2 ? ' (the drain landed mid-sentence)' : ''}`, count === 1, `${count}x: "${near}"`);
  }
  check('captions came from both interpreters', (captionsFrom.get('1') ?? 0) > 0 && (captionsFrom.get('2') ?? 0) > 0, Object.fromEntries(captionsFrom));

  // --- Crash: kill interpreter 2 outright, then keep talking until a line is translated again.
  const victim = interpreters().find((p) => p.attempt === 2);
  if (!victim?.pid) throw new Error('interpreter 2 has no test.pid: is FAULT_INJECTION=1 set for the workers?');
  stamps.kill = Date.now();
  execFileSync('taskkill', ['/PID', String(victim.pid), '/F'], { stdio: 'ignore' });
  console.log(`${T()} >>> killed interpreter 2 (pid ${victim.pid})`);
  const timeline: Record<string, number> = {};
  const watch = setInterval(() => {
    void callNow(id).then((c) => {
      const t = Date.now() - stamps.kill!;
      if (c?.state === 'degraded' && timeline.degraded === undefined) timeline.degraded = t;
      if (c && c.bridgeAttempt === 3 && timeline.requested === undefined) timeline.requested = t;
      if (c?.state === 'live' && c.bridgeAttempt === 3 && timeline.live === undefined) timeline.live = t;
    });
    if (interpreters().some((p) => p.attempt === 3) && timeline.joined === undefined) timeline.joined = Date.now() - stamps.kill!;
  }, 100);
  let recoveredAt = 0;
  for (let n = 0; n < 8 && !recoveredAt; n++) {
    const ended = await caller.say('¿Me escucha? Necesito hablar con la enfermera.');
    const heardAt = await until(
      'a translation',
      () => operator.heard.find((h) => h.at > ended - 3000 && /nurse/i.test(h.text))?.at ?? (Date.now() - ended > 6000 ? -1 : undefined),
      10_000,
    );
    if (heardAt > 0) recoveredAt = heardAt;
  }
  clearInterval(watch);
  console.log(`${T()} crash timeline (ms after the kill): ${JSON.stringify(timeline)}`);
  const replaced = await callNow(id);
  check('a replacement is live after the crash', replaced?.state === 'live' && replaced.bridgeAttempt === 3, replaced);
  check('the caller was interpreted again after the crash', recoveredAt > 0, recoveredAt ? `${((recoveredAt - stamps.kill!) / 1000).toFixed(1)} s from the kill to the first translated line` : 'never');

  console.log(`\nworker 2 log:\n  ${secondLog.slice(-12).join('\n  ')}`);
} catch (err) {
  failures++;
  console.error(err);
} finally {
  await operator.room.disconnect().catch(() => {});
  await caller.room.disconnect().catch(() => {});
  await lk.deleteRoom(roomName).catch(() => {});
  if (second?.pid) {
    try {
      execFileSync('taskkill', ['/PID', String(second.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  }
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  await sleep(500);
  process.exit(failures ? 1 : 0);
}
