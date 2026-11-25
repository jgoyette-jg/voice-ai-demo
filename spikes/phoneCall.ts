/**
 * Day 1 phone test. Plays the operator in Room B while someone calls the number.
 *
 *   echo  operator repeats what it hears 2 s later, so hearing yourself proves audio both ways
 *   tone  operator sends a steady 1000 Hz; run the worker with INTERPRETER_TEST=tone, which speaks
 *         2000 Hz to the customer. Any 1000 Hz on the phone is a leak
 *
 * `--fake-caller` stands in for the phone: a participant with kind=sip, dispatched the same way.
 * `--loopback` dials our own number through the carrier from a separate room and records what that
 * caller receives. It can only dial PHONE_NUMBER. Add `--caller-tone` to send 440 Hz as the caller.
 * `--steady` skips the operator's forced reconnect (pair with INTERPRETER_TEST=tone-steady).
 * `--leak` publishes 1000 Hz into the customer's room for 3 s: the detector must catch it.
 * Every call also records what LiveKit sends toward the phone, on the same clock.
 */
import { AudioFrame, ParticipantKind, Room, RoomEvent, SimulateScenarioKind } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient, SipClient, type VideoGrant } from 'livekit-server-sdk';
import { deskRoomFor, listen, OPERATOR, SAMPLE_RATE, Sink } from '../apps/interpreter/src/bridge.ts';
import { Ear, speak } from './ear.ts';
import { Tape } from './tape.ts';

const mode = process.argv[2];
if (mode !== 'echo' && mode !== 'tone') throw new Error('usage: phoneCall.ts echo|tone [--fake-caller]');
const fake = process.argv.includes('--fake-caller');
const loopback = process.argv.includes('--loopback');
const run = new Date().toISOString().replace(/[:.]/g, '-');
const t0 = Date.now();
const log = (what: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(2)}s  ${what}`);

const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
const rooms = new RoomServiceClient(http, key, secret);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stop = new AbortController();
const opened: Room[] = [];

async function join(room: string, identity: string, grant: Partial<VideoGrant> = {}, kind?: 'sip'): Promise<Room> {
  const token = new AccessToken(key, secret, { identity, ttl: 900 });
  if (kind) token.kind = kind;
  token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, ...grant });
  const r = new Room();
  await r.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  opened.push(r);
  return r;
}

async function waitForCall(): Promise<string> {
  const before = new Set((await rooms.listRooms()).map((r) => r.name));
  console.log('waiting for a call...');
  for (;;) {
    const found = (await rooms.listRooms()).find((r) => r.name.startsWith('call-') && !before.has(r.name));
    if (found) return found.name;
    await sleep(500);
  }
}

async function fakeCall(): Promise<{ name: string; phone: Room }> {
  const name = `call-fake-${Date.now().toString(36)}`;
  const phone = await join(name, 'sip_fake', {}, 'sip');
  await new AgentDispatchClient(http, key, secret).createDispatch(name, 'interpreter');
  await speak(phone, 440, stop.signal);
  return { name, phone };
}

/** Repeats the customer's audio back after a delay. */
async function echo(room: Room, delayMs: number) {
  const sink = await Sink.publish(room, 'echo');
  const n = SAMPLE_RATE / 100;
  for (let i = 0; i < delayMs / 10; i++) backlog.push(new AudioFrame(new Int16Array(n), SAMPLE_RATE, 1, n));
  listen(room, 'interpreter', async (frames) => {
    for await (const f of frames) {
      backlog.push(f);
      void sink.write(backlog.shift()!);
    }
  });
}
const backlog: AudioFrame[] = [];

const recRoom = `rec-${run}`;
let received: Tape | null = null;

/** A caller we control: LiveKit SIP -> carrier -> our own number -> LiveKit SIP. */
async function dialOurselves() {
  const recorder = await join(recRoom, 'recorder');
  received = new Tape(recorder, t0, (p) => p.kind === ParticipantKind.SIP);
  if (process.argv.includes('--caller-tone')) await speak(recorder, 440, stop.signal);
  const sip = new SipClient(http, key, secret);
  await sip.createSipParticipant(process.env.SIP_OUTBOUND_TRUNK_ID!, process.env.PHONE_NUMBER!, recRoom, {
    participantIdentity: 'loopback',
    hidePhoneNumber: true,
    krispEnabled: false,
    ringingTimeout: 20,
    maxCallDuration: 90,
    waitUntilAnswered: true,
  });
  log('loopback answered');
}

async function waitForLoopback(): Promise<string> {
  const arrival = waitForCall();
  const [name] = await Promise.all([arrival, sleep(1500).then(dialOurselves)]);
  return name;
}

const call = fake
  ? await fakeCall()
  : { name: await (loopback ? waitForLoopback() : waitForCall()).catch(fail), phone: null };

async function fail(err: unknown): Promise<never> {
  console.error(err);
  await rooms.deleteRoom(recRoom).catch(() => {});
  process.exit(1);
}
// Never print participant identities here: they may be derived from the caller's number.
log(`call arrived (t0=${t0})`);

const probe = await join(call.name, 'probe', { canPublish: false, hidden: true });
const ended = new Promise<void>((resolve) => {
  probe.on(RoomEvent.Disconnected, () => resolve());
  probe.on(RoomEvent.ParticipantDisconnected, (p) => {
    if (p.kind === ParticipantKind.SIP) resolve();
  });
});
// The SIP mixer plays every track in the room except the caller's own.
const toPhone = new Ear(probe, [440, 1000, 2000], (p) => p.kind !== ParticipantKind.SIP);
const sent = new Tape(probe, t0, (p) => p.kind !== ParticipantKind.SIP);
const operator = await join(deskRoomFor(call.name), OPERATOR);
const atOperator = new Ear(operator, [440, 1000, 2000]);

if (mode === 'echo') await echo(operator, 2000);
else await speak(operator, 1000, stop.signal);

let leak = 0;
let heard = 0;
let silentAtEnd = 0; // consecutive silent seconds; a peak alone would hide audio that never recovered
let maxSilent = 0;
const tick = setInterval(() => {
  if (mode === 'tone') leak = Math.max(leak, toPhone.get(1000));
  const now = toPhone.get(mode === 'tone' ? 2000 : 440);
  heard = Math.max(heard, now);
  silentAtEnd = now > 1500 ? 0 : silentAtEnd + 1;
  if (heard > 1500) maxSilent = Math.max(maxSilent, silentAtEnd);
  log(`to phone: ${toPhone}   |   at operator: ${atOperator}`);
  toPhone.reset();
  atOperator.reset();
}, 1000);

if (mode === 'tone' && !process.argv.includes('--steady')) {
  setTimeout(() => {
    operator.once(RoomEvent.Reconnected, () => log('operator: reconnected'));
    log('operator: forcing full reconnect');
    void operator.simulateScenario(SimulateScenarioKind.SIMULATE_FULL_RECONNECT).catch(console.error);
  }, 5_000);
}

if (process.argv.includes('--leak')) {
  setTimeout(() => {
    void (async () => {
      const until = new AbortController();
      const leaker = await join(call.name, 'leaker');
      await speak(leaker, 1000, until.signal);
      log('deliberate leak on');
      await sleep(3000);
      until.abort();
      await leaker.disconnect();
      log('deliberate leak off');
    })().catch(console.error);
  }, 8_000);
}

await Promise.race([ended, fake || loopback ? sleep(mode === 'tone' ? 35_000 : 10_000) : new Promise(() => {})]);
clearInterval(tick);
if (loopback) await rooms.deleteRoom(recRoom); // hangs up the leg we placed

const publishers = fake
  ? (await rooms.listParticipants(call.name)).filter((p) => p.tracks.length > 0).map((p) => p.identity)
  : [];
if (fake) console.log(`publishing in the customer room: ${publishers.join(', ')}`);
const ok = heard > 1500 && leak < 100 && silentAtEnd < 3;
if (mode === 'tone')
  console.log(`${ok ? 'PASS' : 'FAIL'}  peak to phone: 2000Hz=${heard} 1000Hz=${leak}, longest silence ${maxSilent}s, silent at end ${silentAtEnd}s`);
else if (fake) console.log(`${ok ? 'PASS' : 'FAIL'}  caller heard itself back: 440Hz=${heard}, silent at end ${silentAtEnd}s`);

const tapes: Array<[string, Tape | null]> = [['sent', sent], ['received', received]];
for (const [name, tape] of tapes) {
  if (!tape) continue;
  const path = `recordings/${run}-${name}.wav`;
  tape.save(path);
  console.log(path, tape.notes.map((n) => `${n.t.toFixed(2)}s ${n.what}`).join(', '));
}

stop.abort();
await Promise.allSettled(opened.map((r) => r.disconnect()));
await sleep(1000);
process.exit(ok || (mode === 'echo' && !fake) ? 0 : 1);
