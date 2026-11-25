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
import { Room, RoomEvent, SimulateScenarioKind } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient, type VideoGrant } from 'livekit-server-sdk';
import { runLeg, Sink } from '../apps/interpreter/src/bridge.ts';
import { toneAs } from '../apps/interpreter/src/selfTest.ts';
import { Ear, speak } from './ear.ts';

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
    const ear = new Ear(phone, ALL);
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
  const phoneEar = new Ear(phone, ALL);
  const operatorEar = new Ear(operatorB, ALL);
  const originalEar = new Ear(operatorA, ALL);

  await speak(phone, CUSTOMER, stop.signal);
  await speak(operatorB, OPERATOR, stop.signal);
  const stopLegs = [
    await runLeg({ from: interpB, speaker: 'operator', to: interpA, trackName: 'to-customer', process: toneAs(TO_CUSTOMER) }),
    await runLeg({ from: interpA, speaker: 'customer', to: interpB, trackName: 'to-operator', process: toneAs(TO_OPERATOR) }),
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
