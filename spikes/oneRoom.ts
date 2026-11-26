/**
 * One room, real phone leg, supervisor listen / whisper / barge, isolated only by track permissions.
 * Dials our own number (PHONE_NUMBER only) and measures what each party hears per phase.
 *
 *   operator mic 1000 Hz | supervisor mic 1400 Hz | interpreter to customer 2000 Hz, to operator 2600 Hz
 *
 * Uses the same `Audience` wrapper as the interpreter: run before upgrading `@livekit/rtc-node`.
 */
import { ParticipantKind, Room, SimulateScenarioKind } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient, SipClient } from 'livekit-server-sdk';
import { Audience } from '../apps/interpreter/src/audience.ts';
import { Sink } from '../apps/interpreter/src/bridge.ts';
import { tone } from '../apps/interpreter/src/selfTest.ts';
import { Ear } from './ear.ts';

const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
const rooms = new RoomServiceClient(http, key, secret);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const recRoom = `rec-one-${Date.now().toString(36)}`;
const opened: Room[] = [];
const stop = new AbortController();

async function join(room: string, identity: string, canPublish = true): Promise<Room> {
  const token = new AccessToken(key, secret, { identity, ttl: 600 });
  token.addGrant({ roomJoin: true, room, canPublish, canSubscribe: true });
  const r = new Room();
  await r.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  opened.push(r);
  return r;
}

async function speak(room: Room, name: string, freq: number): Promise<void> {
  const sink = await Sink.publish(room, name);
  const next = tone(freq);
  void (async () => {
    while (!stop.signal.aborted) await sink.write(next());
  })().catch(() => {});
}
const FREQS = [1000, 1400, 2000, 2600];
const before = new Set((await rooms.listRooms()).map((r) => r.name));
const recorder = await join(recRoom, 'recorder');
const phoneEar = new Ear(recorder, FREQS, (p) => p.kind === ParticipantKind.SIP);
let failures = 0;

try {
  const dialing = new SipClient(http, key, secret).createSipParticipant(
    process.env.SIP_OUTBOUND_TRUNK_ID!,
    process.env.PHONE_NUMBER!,
    recRoom,
    { participantIdentity: 'loopback', hidePhoneNumber: true, krispEnabled: false, ringingTimeout: 25, maxCallDuration: 120, waitUntilAnswered: true },
  );
  dialing.catch(() => {});
  let call = '';
  for (let i = 0; i < 60 && !call; i++) {
    call = (await rooms.listRooms()).find((r) => r.name.startsWith('call-') && !before.has(r.name))?.name ?? '';
    if (!call) await sleep(300);
  }
  if (!call) throw new Error('the call never arrived');

  // Everyone locks to nobody before publishing anything.
  const interpreter = await join(call, 'interpreter');
  const interpreterAudience = Audience.lock(interpreter);
  const operator = await join(call, 'operator');
  const operatorAudience = Audience.lock(operator);
  const supervisor = await join(call, 'supervisor');
  const supervisorAudience = Audience.lock(supervisor);
  const ears = {
    phone: phoneEar,
    operator: new Ear(operator, FREQS),
    supervisor: new Ear(supervisor, FREQS),
    interpreter: new Ear(interpreter, FREQS),
  };

  let caller = '';
  for (let i = 0; i < 40 && !caller; i++) {
    caller = [...interpreter.remoteParticipants.values()].find((p) => p.kind === ParticipantKind.SIP)?.identity ?? '';
    if (!caller) await sleep(250);
  }
  if (!caller) throw new Error('no SIP participant in the room');

  await speak(operator, 'mic', 1000);
  await speak(supervisor, 'mic', 1400);
  await speak(interpreter, 'to-customer', 2000);
  await speak(interpreter, 'to-operator', 2600);
  interpreterAudience.allow([
    { identity: caller, tracks: ['to-customer'] },
    { identity: 'operator', tracks: ['to-operator'] },
    'supervisor',
  ]);
  const listen = () => supervisorAudience.allow([]);
  const whisper = () => supervisorAudience.allow(['operator']);
  const barge = () => supervisorAudience.allow(['operator', 'interpreter', caller]);

  const phase = async (label: string, want: { phone: number[]; operator: number[]; supervisor: number[] }, act: () => unknown, settle = 2500) => {
    await act();
    // Audio leaving a stricter phase is still in flight across the carrier; measured separately below.
    await sleep(settle);
    for (const e of Object.values(ears)) e.reset();
    await sleep(3000);
    for (const who of ['phone', 'operator', 'supervisor'] as const) {
      const heard = FREQS.filter((f) => ears[who].get(f) > 1500);
      const faint = FREQS.filter((f) => !want[who].includes(f) && ears[who].get(f) > 150);
      const ok = heard.join() === want[who].join() && faint.length === 0;
      if (!ok) failures++;
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(44)} ${who.padEnd(10)} ${ears[who]}`);
    }
  };

  const base = { phone: [2000], operator: [2600], supervisor: [1000, 2000, 2600] };
  const whispered = { ...base, operator: [1400, 2600] };
  operatorAudience.allow(['interpreter', 'supervisor']);
  await Promise.race([dialing, sleep(15_000)]);

  await phase('listen', base, listen, 4000);
  await phase('whisper: operator only', whispered, whisper);
  await phase('barge: everyone', { ...whispered, phone: [1400, 2000] }, barge);

  // How long does the customer still hear the supervisor after barge ends?
  const ended = Date.now();
  whisper();
  let lastHeard = ended;
  for (let i = 0; i < 40; i++) {
    phoneEar.reset();
    await sleep(100);
    if (phoneEar.get(1400) > 150) lastHeard = Date.now();
  }
  console.log(`      barge ended: customer last heard supervisor after ${lastHeard - ended} ms (includes carrier delay)`);
  await phase('back to whisper', whispered, () => {}, 0);

  // Reconnects: watch the phone the whole time, not just after settling.
  for (const [label, room] of [['operator', operator], ['supervisor', supervisor]] as const) {
    phoneEar.reset();
    await room.simulateScenario(SimulateScenarioKind.SIMULATE_FULL_RECONNECT);
    await sleep(5000);
    const leak = Math.max(phoneEar.get(1000), phoneEar.get(1400), phoneEar.get(2600));
    if (leak > 250) failures++;
    console.log(`${leak > 250 ? 'FAIL' : 'PASS'}  ${`${label} full reconnect, nothing leaks during`.padEnd(44)} phone      ${phoneEar}`);
    await phase(`${label} reconnected while whispering`, whispered, () => {}, 0);
  }
  // Its tracks come back with new sids; the wrapper must follow them, and nothing may leak meanwhile.
  phoneEar.reset();
  await interpreter.simulateScenario(SimulateScenarioKind.SIMULATE_FULL_RECONNECT);
  await sleep(5000);
  const crossed = Math.max(phoneEar.get(1000), phoneEar.get(1400), phoneEar.get(2600));
  if (crossed > 250) failures++;
  console.log(`${crossed > 250 ? 'FAIL' : 'PASS'}  ${'interpreter full reconnect, nothing leaks during'.padEnd(44)} phone      ${phoneEar}`);
  await phase('interpreter re-granted itself after republish', whispered, () => {}, 0);
} catch (err) {
  failures++;
  console.error(err);
} finally {
  stop.abort();
  await rooms.deleteRoom(recRoom).catch(() => {}); // hangs up the leg we placed
  await Promise.allSettled(opened.map((r) => r.disconnect()));
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  await sleep(1000);
  process.exit(failures ? 1 : 0);
}
