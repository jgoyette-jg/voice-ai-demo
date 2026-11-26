/**
 * Phone test. Plays the operator in the call room while someone calls the number.
 *
 *   echo  operator repeats what the interpreter gives it 2 s later, so hearing yourself back proves
 *         audio both ways through the interpreter
 *   tone  operator sends a steady 1000 Hz; run the worker with INTERPRETER_TEST=tone, which speaks
 *         2000 Hz to the customer. Any 1000 Hz at the phone is a leak
 *
 * The operator locks its mic to the interpreter, as the browser will.
 *
 * `--fake-caller` stands in for the phone: a participant with kind=sip, dispatched the same way.
 * `--loopback` dials our own number through the carrier from a separate room and records what that
 * caller receives. It can only dial PHONE_NUMBER. Add `--caller-tone` to send 440 Hz as the caller.
 * `--steady` skips the operator's forced reconnect (pair with INTERPRETER_TEST=tone-steady).
 * `--leak` publishes 1000 Hz into the call room with no permissions for 3 s: the check must catch it.
 * A real call from a phone has no ear at the phone; listen, or use `--loopback`.
 */
import { AudioFrame, ParticipantKind, Room, RoomEvent, SimulateScenarioKind } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient, SipClient, type VideoGrant } from 'livekit-server-sdk';
import { Audience } from '../apps/interpreter/src/audience.ts';
import { listen, OPERATOR, SAMPLE_RATE, Sink } from '../apps/interpreter/src/bridge.ts';
import { onHangup } from '../apps/interpreter/src/hangup.ts';
import { Ear, speak } from './ear.ts';
import { Tape } from './tape.ts';

const mode = process.argv[2];
if (mode !== 'echo' && mode !== 'tone') throw new Error('usage: phoneCall.ts echo|tone [--fake-caller|--loopback]');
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
const FREQS = [440, 1000, 2000];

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

let atPhone: Ear | null = null;

async function fakeCall(): Promise<string> {
  const name = `call-fake-${Date.now().toString(36)}`;
  const phone = await join(name, 'sip_fake', {}, 'sip');
  atPhone = new Ear(phone, FREQS);
  await new AgentDispatchClient(http, key, secret).createDispatch(name, 'interpreter');
  await speak(phone, 440, stop.signal);
  return name;
}

const recRoom = `rec-${run}`;
let received: Tape | null = null;

/** A caller we control: LiveKit SIP -> carrier -> our own number -> LiveKit SIP. */
async function dialOurselves() {
  const recorder = await join(recRoom, 'recorder');
  const isLeg = (p: { kind: ParticipantKind }) => p.kind === ParticipantKind.SIP;
  received = new Tape(recorder, t0, isLeg);
  atPhone = new Ear(recorder, FREQS, isLeg);
  if (process.argv.includes('--caller-tone')) await speak(recorder, 440, stop.signal);
  await new SipClient(http, key, secret).createSipParticipant(process.env.SIP_OUTBOUND_TRUNK_ID!, process.env.PHONE_NUMBER!, recRoom, {
    participantIdentity: 'loopback',
    hidePhoneNumber: true,
    krispEnabled: false,
    ringingTimeout: 20,
    maxCallDuration: 90,
    waitUntilAnswered: true,
  });
  log('loopback answered');
}

async function fail(err: unknown): Promise<never> {
  console.error(err);
  await rooms.deleteRoom(recRoom).catch(() => {});
  process.exit(1);
}

const callRoom = await (fake
  ? fakeCall()
  : loopback
    ? Promise.all([waitForCall(), sleep(1500).then(dialOurselves)]).then(([name]) => name)
    : waitForCall()
).catch(fail);
// Never print participant identities here: they may be derived from the caller's number.
log(`call arrived (t0=${t0})`);

const operator = await join(callRoom, OPERATOR);
const mine = Audience.lock(operator);
const find = async (kind: ParticipantKind) => {
  for (let i = 0; i < 80; i++) {
    const found = [...operator.remoteParticipants.values()].find((p) => p.kind === kind)?.identity;
    if (found) return found;
    await sleep(250);
  }
  return fail(new Error(`no participant of kind ${kind} joined`));
};
const interpreter = await find(ParticipantKind.AGENT);
// Our own reconnects briefly report everyone as gone, so use the same check as the worker.
const ended = new Promise<void>(async (resolve) => {
  operator.on(RoomEvent.Disconnected, () => resolve());
  onHangup(operator, await find(ParticipantKind.SIP), resolve);
});
mine.allow([interpreter]);
// What the interpreter gives the operator; the operator also hears the caller's original voice.
const atOperator = new Ear(operator, FREQS, (p) => p.kind === ParticipantKind.AGENT);

/** Repeats what the interpreter gives the operator, after a delay. */
async function echo(delayMs: number) {
  const sink = await Sink.publish(operator, 'echo');
  const n = SAMPLE_RATE / 100;
  const backlog: AudioFrame[] = [];
  for (let i = 0; i < delayMs / 10; i++) backlog.push(new AudioFrame(new Int16Array(n), SAMPLE_RATE, 1, n));
  listen(operator, interpreter, async (frames) => {
    for await (const f of frames) {
      backlog.push(f);
      void sink.write(backlog.shift()!);
    }
  });
}

if (mode === 'echo') await echo(2000);
else await speak(operator, 1000, stop.signal);

let leak = 0;
let heard = 0;
let silentAtEnd = 0; // consecutive silent seconds; a peak alone would hide audio that never recovered
let maxSilent = 0;
const tick = setInterval(() => {
  if (atPhone) {
    if (mode === 'tone') leak = Math.max(leak, atPhone.get(1000));
    const now = atPhone.get(mode === 'tone' ? 2000 : 440);
    heard = Math.max(heard, now);
    silentAtEnd = now > 1500 ? 0 : silentAtEnd + 1;
    if (heard > 1500) maxSilent = Math.max(maxSilent, silentAtEnd);
  }
  log(`at phone: ${atPhone ?? 'not measured'}   |   from interpreter at operator: ${atOperator}`);
  atPhone?.reset();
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
      const leaker = await join(callRoom, 'leaker');
      await speak(leaker, 1000, until.signal);
      log('deliberate leak on');
      await sleep(3000);
      until.abort();
      await leaker.disconnect();
      log('deliberate leak off');
    })().catch(console.error);
  }, 8_000);
}

const planned = mode === 'tone' ? 35_000 : 10_000;
await Promise.race([ended, fake || loopback ? sleep(planned) : new Promise(() => {})]);
// A test call that ends before its planned length tested less than it claims.
const short = (fake || loopback) && Date.now() - t0 < planned - 1000;
if (short) log('FAIL  call ended before the planned length');
clearInterval(tick);
if (loopback) await rooms.deleteRoom(recRoom); // hangs up the leg we placed

const ok = heard > 1500 && leak < 100 && silentAtEnd < 3 && !short;
if (atPhone && mode === 'tone')
  console.log(`${ok ? 'PASS' : 'FAIL'}  peak at phone: 2000Hz=${heard} 1000Hz=${leak}, longest silence ${maxSilent}s, silent at end ${silentAtEnd}s`);
else if (atPhone) console.log(`${ok ? 'PASS' : 'FAIL'}  caller heard itself back: 440Hz=${heard}, silent at end ${silentAtEnd}s`);
if (received) {
  const path = `recordings/${run}-received.wav`;
  (received as Tape).save(path);
  console.log(path, (received as Tape).notes.map((n) => `${n.t.toFixed(2)}s ${n.what}`).join(', '));
}

stop.abort();
mine.close();
await Promise.allSettled(opened.map((r) => r.disconnect()));
await sleep(1000);
process.exit(ok || !atPhone ? 0 : 1);
