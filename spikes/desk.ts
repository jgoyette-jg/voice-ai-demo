/**
 * End to end through the API, the intake and the interpreter, with a simulated caller.
 * Needs `pnpm api`, `pnpm intake` and the interpreter worker with INTERPRETER_TEST=tone-steady.
 *
 *   caller rings -> intake offers -> two operators race -> winner joins -> interpreter live
 *   -> interpreter process killed -> replacement live -> operator leaves -> back to queue -> hang up
 */
import { ParticipantKind, Room, RoomEvent } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { Audience } from '../apps/interpreter/src/audience.ts';
import { Ear, speak } from './ear.ts';

const API = process.env.API_URL!;
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
const rooms = new RoomServiceClient(http, key, secret);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const T = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
const stop = new AbortController();
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failures++;
  console.log(`${T()} ${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
};

interface Call { id: string; state: string; bridgeAttempt: number; operatorId: string | null }
const calls = async (): Promise<Call[]> => (await fetch(`${API}/api/calls`)).json() as Promise<Call[]>;
const post = (path: string, body: object) =>
  fetch(`${API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function until<T>(what: string, get: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await get();
    if (v !== undefined) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const roomName = `call-e2e-${Date.now().toString(36)}`;
const token = new AccessToken(key, secret, { identity: 'sip_e2e', ttl: 600 });
token.kind = 'sip';
token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
const phone = new Room();
let operator: Room | undefined;

try {
  await phone.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  const atPhone = new Ear(phone, [440, 1000, 2000]);
  await speak(phone, 300, stop.signal); // the caller's voice
  await new AgentDispatchClient(http, key, secret).createDispatch(roomName, 'intake'); // the dispatch rule does this for real SIP
  console.log(`${T()} caller in ${roomName}`);

  const offered = await until('the call to be offered', async () => (await calls()).find((c) => c.state === 'offered'));
  check('intake registered and offered the call', true, offered.id);
  atPhone.reset();
  await sleep(3500);
  check('caller hears the hold tone', atPhone.get(440) > 300, `440Hz=${atPhone.get(440)}`);

  const [a, b] = await Promise.all([post(`/api/calls/${offered.id}/claim`, { operatorId: 'ana' }), post(`/api/calls/${offered.id}/claim`, { operatorId: 'ben' })]);
  check('two simultaneous claims: one 200, one 409', [a.status, b.status].sort().join() === '200,409', `${a.status} ${b.status}`);
  const won = (await (a.status === 200 ? a : b).json()) as { token: string; url: string };

  operator = new Room();
  await operator.connect(won.url, won.token, { autoSubscribe: true, dynacast: false });
  const mine = Audience.lock(operator);
  const regrant = () =>
    mine.allow([...operator!.remoteParticipants.values()].filter((p) => p.attributes.role === 'interpreter').map((p) => p.identity));
  operator.on(RoomEvent.ParticipantConnected, regrant).on(RoomEvent.ParticipantAttributesChanged, regrant).on(RoomEvent.ParticipantDisconnected, regrant);
  regrant();
  const atOperator = new Ear(operator, [300, 2000], (p) => p.attributes.role === 'interpreter');
  await speak(operator, 1000, stop.signal);

  const live = await until('live', async () => (await calls()).find((c) => c.id === offered.id && c.state === 'live'));
  check('interpreter live', live.bridgeAttempt === 1, `attempt ${live.bridgeAttempt}`);
  await until('the intake to leave', async () =>
    [...phone.remoteParticipants.values()].some((p) => p.attributes.role === 'intake') ? undefined : true);
  check('intake left after handoff', true);
  atPhone.reset();
  atOperator.reset();
  await sleep(3000);
  check('caller hears the interpreter, not the operator', atPhone.get(2000) > 1500 && atPhone.get(1000) < 100, atPhone);
  check('operator hears the interpreter', atOperator.get(300) > 1500, atOperator);

  // --- Kill the interpreter process outright.
  const interpreter = [...phone.remoteParticipants.values()].find((p) => p.attributes.role === 'interpreter');
  const pid = Number(interpreter?.attributes['test.pid']);
  check('found the interpreter process', pid > 0, pid);
  const killedAt = Date.now();
  process.kill(pid, 'SIGKILL');
  let lastLeak = 0;
  const ear = setInterval(() => {
    lastLeak = Math.max(lastLeak, atPhone.get(1000));
    atPhone.reset();
  }, 200);
  let firstAudio = 0;
  const watchAudio = setInterval(() => {
    if (!firstAudio && atPhone.get(2000) > 1500 && Date.now() - killedAt > 1500) firstAudio = Date.now();
  }, 100);
  const degradedAt = await until('degraded', async () => ((await calls()).find((c) => c.id === offered.id)?.state === 'degraded' ? Date.now() : undefined));
  const back = await until('a replacement to be live', async () => (await calls()).find((c) => c.id === offered.id && c.state === 'live' && c.bridgeAttempt === 2), 45_000);
  const liveAt = Date.now();
  await until('caller to hear the replacement', async () => (firstAudio ? true : undefined), 15_000).catch(() => undefined);
  clearInterval(watchAudio);
  clearInterval(ear);
  check('replacement interpreter live', back.bridgeAttempt === 2,
    `killed -> degraded ${((degradedAt - killedAt) / 1000).toFixed(1)}s, -> live ${((liveAt - killedAt) / 1000).toFixed(1)}s, -> caller hears it ${firstAudio ? ((firstAudio - killedAt) / 1000).toFixed(1) + 's' : 'never'}`);
  check('no operator audio reached the caller while replacing', lastLeak < 100, `1000Hz peak=${lastLeak}`);
  const agents = [...phone.remoteParticipants.values()].filter((p) => p.attributes.role === 'interpreter');
  console.log(`${T()} interpreters still listed in the room: ${agents.map((p) => p.attributes.attempt).join(', ')}`);

  // --- The operator drops out: after the grace period the call returns to the queue.
  await operator.disconnect();
  const releasedAt = Date.now();
  const requeued = await until('requeue', async () => (await calls()).find((c) => c.id === offered.id && c.state === 'offered'), 40_000);
  check('operator gone -> call back in the queue', requeued.operatorId === null, `after ${((Date.now() - releasedAt) / 1000).toFixed(1)}s`);
  await until('the interpreter to leave', async () =>
    [...phone.remoteParticipants.values()].some((p) => p.attributes.role === 'interpreter') ? undefined : true, 20_000);
  check('interpreter left when the call was requeued', true);

  // --- Hang up through the API.
  await post(`/api/calls/${offered.id}/hangup`, { operatorId: 'ana' });
  await until('room gone', async () => ((await rooms.listRooms([roomName])).length === 0 ? true : undefined), 15_000);
  const all = await calls();
  check('hang up ends the call and deletes the room', !all.some((c) => c.id === offered.id));
} catch (err) {
  failures++;
  console.error(err);
} finally {
  stop.abort();
  await operator?.disconnect().catch(() => {});
  await phone.disconnect().catch(() => {});
  await rooms.deleteRoom(roomName).catch(() => {});
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  await sleep(800);
  process.exit(failures ? 1 : 0);
}
