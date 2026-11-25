/**
 * Day 1 isolation proof, without a phone.
 *
 * A fake phone leg behaves like LiveKit's SIP bridge: it subscribes to every audio track in its
 * room. Every speaker is a distinct tone, so a leak is a measurement rather than an opinion.
 *   operator mic 1000 Hz | customer 440 Hz
 *   interpreter to customer 2000 Hz | interpreter to operator 3000 Hz
 *
 * Includes a negative control (naive one-room layout must leak), so a broken detector cannot pass.
 */
import { AudioFrame, AudioStream, Room, RoomEvent, SimulateScenarioKind, TrackKind } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient, type VideoGrant } from 'livekit-server-sdk';
import { runLeg, SAMPLE_RATE, Sink } from '../apps/interpreter/src/bridge.ts';

const url = process.env.LIVEKIT_URL ?? 'ws://127.0.0.1:7880';
const key = process.env.LIVEKIT_API_KEY ?? 'devkey';
const secret = process.env.LIVEKIT_API_SECRET ?? 'devsecret-local-only-not-a-real-secret';
const rooms = new RoomServiceClient(url.replace(/^ws/, 'http'), key, secret);
const run = Date.now().toString(36);
const opened: Room[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CUSTOMER = 440;
const OPERATOR = 1000;
const TO_CUSTOMER = 2000;
const TO_OPERATOR = 3000;
const ALL = [CUSTOMER, OPERATOR, TO_CUSTOMER, TO_OPERATOR];

async function join(room: string, identity: string, grant: Partial<VideoGrant> = {}): Promise<Room> {
  const token = new AccessToken(key, secret, { identity, ttl: 600 });
  token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, ...grant });
  const r = new Room();
  await r.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  opened.push(r);
  return r;
}

function tone(freq: number) {
  const n = SAMPLE_RATE / 100; // 10 ms
  let phase = 0;
  return () => {
    const data = new Int16Array(n);
    for (let i = 0; i < n; i++) data[i] = Math.sin((2 * Math.PI * freq * phase++) / SAMPLE_RATE) * 8000;
    return new AudioFrame(data, SAMPLE_RATE, 1, n);
  };
}

async function speak(room: Room, freq: number, stop: AbortSignal) {
  const sink = await Sink.publish(room, `tone-${freq}`);
  const next = tone(freq);
  void (async () => {
    while (!stop.aborted) await sink.write(next());
  })().catch(() => {});
}

/** Stand-in for STT/LLM/TTS: emits its own tone for as long as it hears someone. */
const interpretAs = (freq: number) => {
  const next = tone(freq);
  return async function* (frames: AsyncIterable<AudioFrame>) {
    let held = 0;
    for await (const f of frames) {
      held += f.samplesPerChannel;
      for (; held >= SAMPLE_RATE / 100; held -= SAMPLE_RATE / 100) yield next();
    }
  };
};

/** Goertzel: amplitude of one frequency. */
function level(samples: Int16Array, freq: number): number {
  const c = 2 * Math.cos((2 * Math.PI * freq) / SAMPLE_RATE);
  let a = 0;
  let b = 0;
  for (const x of samples) [a, b] = [x + c * a - b, a];
  return (2 * Math.sqrt(Math.max(0, a * a + b * b - c * a * b))) / samples.length;
}

/** Hears everything in the room, like the SIP mixer. Tracks the peak per frequency since reset. */
class Ear {
  private peaks = new Map<number, number>();
  constructor(room: Room) {
    const attach = (track: ConstructorParameters<typeof AudioStream>[0]) => void this.pump(track).catch(() => {});
    room.on(RoomEvent.TrackSubscribed, (t) => {
      if (t.kind === TrackKind.KIND_AUDIO) attach(t);
    });
    for (const p of room.remoteParticipants.values())
      for (const pub of p.trackPublications.values()) if (pub.track?.kind === TrackKind.KIND_AUDIO) attach(pub.track);
  }
  private async pump(track: ConstructorParameters<typeof AudioStream>[0]) {
    const reader = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 }).getReader();
    const window = new Int16Array(SAMPLE_RATE / 10);
    let fill = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      for (const s of value.data) {
        window[fill++] = s;
        if (fill < window.length) continue;
        fill = 0;
        for (const f of ALL) this.peaks.set(f, Math.max(this.peaks.get(f) ?? 0, level(window, f)));
      }
    }
  }
  reset() {
    this.peaks.clear();
  }
  get(freq: number) {
    return Math.round(this.peaks.get(freq) ?? 0);
  }
  toString() {
    return ALL.map((f) => `${f}Hz=${this.get(f)}`).join('  ');
  }
}

const HEARD = 1500;
// Speech codecs leave small sidebands, so "silent" is a small fraction of the 8000 amplitude.
const SILENT = 100;
let failures = 0;
function check(name: string, ok: boolean, detail: unknown = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
}

const isolated = (label: string, ear: Ear) =>
  check(`${label}: customer hears interpreter, never the operator`, ear.get(TO_CUSTOMER) > HEARD && ear.get(OPERATOR) < SILENT, ear);

async function main() {
  const stop = new AbortController();
  const A = `spike-${run}-a`;
  const B = `spike-${run}-b`;

  // --- Negative control: everyone in one room, as in the naive design.
  {
    const one = `spike-${run}-naive`;
    const halt = new AbortController();
    const phone = await join(one, 'customer');
    const ear = new Ear(phone);
    await speak(await join(one, 'operator'), OPERATOR, halt.signal);
    await sleep(2500);
    check('control: one-room layout leaks the operator (detector works)', ear.get(OPERATOR) > HEARD, ear);
    halt.abort();
  }

  // --- Two rooms, one process holding both connections.
  const phone = await join(A, 'customer');
  const operatorB = await join(B, 'operator');
  const operatorA = await join(A, 'operator-listen', { canPublish: false });
  const interpA = await join(A, 'interpreter');
  const interpB = await join(B, 'interpreter');
  const phoneEar = new Ear(phone);
  const operatorEar = new Ear(operatorB);
  const originalEar = new Ear(operatorA);

  await speak(phone, CUSTOMER, stop.signal);
  await speak(operatorB, OPERATOR, stop.signal);
  const stopLegs = [
    await runLeg({ from: interpB, speaker: 'operator', to: interpA, trackName: 'to-customer', process: interpretAs(TO_CUSTOMER) }),
    await runLeg({ from: interpA, speaker: 'customer', to: interpB, trackName: 'to-operator', process: interpretAs(TO_OPERATOR) }),
  ];
  await sleep(3000);
  isolated('steady state', phoneEar);
  check('operator hears interpreter in B, no raw customer', operatorEar.get(TO_OPERATOR) > HEARD && operatorEar.get(CUSTOMER) < SILENT, operatorEar);
  check('operator hears the original in A', originalEar.get(CUSTOMER) > HEARD, originalEar);

  // --- A listen-only token cannot publish into the customer's room.
  const denied = await Promise.race([
    Sink.publish(operatorA, 'sneaky').then(() => 'published', (e: Error) => `rejected: ${e.message}`),
    sleep(6000).then(() => 'timed out, not published'),
  ]);
  const inA = await rooms.listParticipants(A);
  const tracks = inA.find((p) => p.identity === 'operator-listen')?.tracks.length ?? 0;
  check('listen-only operator cannot publish in A', tracks === 0 && denied !== 'published', denied);

  // --- Full reconnects, one side at a time.
  for (const [label, room] of [['operator', operatorB], ['interpreter A', interpA], ['interpreter B', interpB], ['customer', phone]] as const) {
    phoneEar.reset();
    let reconnected = false;
    room.once(RoomEvent.Reconnected, () => (reconnected = true));
    try {
      await room.simulateScenario(SimulateScenarioKind.SIMULATE_FULL_RECONNECT);
    } catch (e) {
      console.log(`  simulateScenario: ${(e as Error).message}`);
    }
    await sleep(6000);
    const leakDuring = phoneEar.get(OPERATOR);
    phoneEar.reset();
    await sleep(2000);
    check(`${label} full reconnect happened`, reconnected);
    check(`${label} reconnect: no leak during`, leakDuring < SILENT, `1000Hz=${leakDuring}`);
    isolated(`${label} reconnect: audio recovered`, phoneEar);
  }

  stop.abort();
  for (const s of stopLegs) s();
}

try {
  await main();
} catch (err) {
  failures++;
  console.error(err);
} finally {
  await Promise.allSettled(opened.map((r) => r.disconnect()));
  for (const name of ['a', 'b', 'naive']) await rooms.deleteRoom(`spike-${run}-${name}`).catch(() => {});
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`);
  // Exiting immediately trips a libuv assertion on Windows + Node 24. Cause not established; settling first avoids it.
  await sleep(1000);
  process.exit(failures === 0 ? 0 : 1);
}
