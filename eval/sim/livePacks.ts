/**
 * Packs are live: a publish changes the next call and never the one in progress, and a pack can add a
 * webhook tool without a deploy.
 *
 *   1. Call A starts on the clinic's active version.
 *   2. While A is in progress, a new version is published: a new greeting, and a webhook tool
 *      `check_appointment` pointing at a local test service.
 *   3. Call B starts: it must be pinned to the new version, hear the new greeting, use the webhook tool
 *      when asked about an appointment, and the service must receive a correctly signed request.
 *   4. Call A keeps its version. The original version is made active again at the end.
 * Needs `pnpm dev` with WEBHOOK_ALLOWED_HOSTS including 127.0.0.1 and SECRETS_KEY set. The test stores
 * the webhook's secret through the API, as an operator would, and removes it at the end.
 *   tsx --env-file=.env eval/sim/livePacks.ts
 */
import type { PackBody } from '@desk/packs';
import { initializeLogger, stt as sttTypes } from '@livekit/agents';
import { makeSTT } from '../../apps/interpreter/src/models.ts';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, ParticipantKind, type RemoteTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { createServer } from 'node:http';
import { sign } from '../../apps/intake/src/webhook.ts';
import { synth } from '../models/synth.ts';
import { signIn } from './session.ts';

initializeLogger({ pretty: false, level: 'error' });
const API = process.env.API_URL!;
// The desk's /api is per org (docs/decisions.md, 21): this runs as riverside-admin, an admin: it publishes packs or sets secrets.
await signIn();
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
// A fresh secret per run, stored the way an operator stores one: no deploy, no environment change.
const HOOK_SECRET = (await import('node:crypto')).randomBytes(24).toString('hex');
const SECRET_NAME = 'live-test-hook';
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
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const json = async <V>(path: string, init?: RequestInit) => (await fetch(`${API}${path}`, init)).json() as Promise<V>;
const post = <V>(path: string, body: unknown) => json<V>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
type CallView = { id: string; state: string; pack: { id: string; version: number } | null; createdAt: string };

// --- The local service behind the webhook tool. It checks the signature as a real receiver would.
const hits: Array<{ ok: boolean; body: { tool: string; arguments: unknown; pack: { version: number } } }> = [];
const service = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const ts = String(req.headers['x-desk-timestamp'] ?? '');
    const ok = req.headers['x-desk-signature'] === `sha256=${sign(HOOK_SECRET, ts, raw)}` && Math.abs(Date.now() / 1000 - Number(ts)) < 300;
    hits.push({ ok, body: JSON.parse(raw) });
    if (!ok) return res.writeHead(401).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ found: true, day: 'Thursday', time: '10:00 am', with: 'Dr. Lee' }));
  });
});
await new Promise<void>((r) => service.listen(0, '127.0.0.1', () => r()));
const hookPort = (service.address() as { port: number }).port;

/** A caller: a SIP-kind participant that speaks and transcribes what the agent says. */
class Caller {
  readonly room = new Room();
  readonly heard: string[] = [];
  private source?: AudioSource;
  constructor(readonly name: string) {}
  async join(roomName: string) {
    const token = new AccessToken(key, secret, { identity: `sip_${this.name}`, ttl: 600 });
    token.kind = 'sip';
    token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
    this.room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _p, who) => {
      if (track.kind === TrackKind.KIND_AUDIO && who.kind === ParticipantKind.AGENT) void this.listen(track).catch(() => {});
    });
    await this.room.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
    const { samples, rate } = await synth('inworld/inworld-tts-2', 'Diego', 'es', 'Hola.');
    this.source = new AudioSource(rate, 1);
    await this.room.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', this.source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
    void samples;
  }
  private async listen(track: RemoteTrack) {
    const stream = makeSTT({ language: 'multi' }).stream();
    void (async () => {
      for await (const ev of stream) {
        const text = ev.alternatives?.[0]?.text.trim();
        if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && text) {
          this.heard.push(text);
          console.log(`${T()}   ${this.name} heard: "${text}"`);
        }
      }
    })().catch(() => {});
    for await (const f of new AudioStream(track, { sampleRate: 16000, numChannels: 1 })) stream.pushFrame(f);
  }
  async say(text: string) {
    const { samples, rate } = await synth('inworld/inworld-tts-2', 'Diego', 'es', text);
    const n = rate / 100;
    const start = performance.now();
    for (let i = 0; i < samples.length + rate; i += n) {
      const frame = new Int16Array(n);
      if (i < samples.length) frame.set(samples.subarray(i, i + n));
      await this.source!.captureFrame(new AudioFrame(frame, rate, 1, n));
      const wait = start + ((i + n) / rate) * 1000 - performance.now();
      if (wait > 0) await sleep(wait);
    }
    console.log(`${T()} ${this.name} said: "${text}"`);
  }
  text() {
    return this.heard.join(' ');
  }
}

async function startCall(name: string, callsBefore: Set<string>): Promise<{ caller: Caller; call: CallView; room: string }> {
  const room = `call-pack-${name}-${Date.now().toString(36)}`;
  const caller = new Caller(name);
  await caller.join(room);
  await new AgentDispatchClient(http, key, secret).createDispatch(room, 'intake');
  const call = await until(`call ${name} to register`, async () => (await json<CallView[]>('/api/calls')).find((c) => !callsBefore.has(c.id) && c.pack));
  callsBefore.add(call.id);
  return { caller, call, room };
}

const original = await json<{ version: number; body: PackBody }>('/api/packs/clinic');
const rooms = new RoomServiceClient(http, key, secret);
const roomsUsed: string[] = [];
try {
  const seen = new Set((await json<CallView[]>('/api/calls')).map((c) => c.id));

  // --- Call A, on the version that is active now.
  const a = await startCall('a', seen);
  roomsUsed.push(a.room);
  check('call A is pinned to the active version', a.call.pack?.version === original.version, a.call.pack);
  await until('call A greeting', () => (/riverside|clinic/i.test(a.caller.text()) ? true : undefined), 20_000);

  // --- Publish while A is in progress: a new greeting and a webhook tool.
  const next: PackBody = structuredClone(original.body);
  next.intake.greeting[0] = { text: 'Welcome to Riverside Clinic, the clinic that never sleeps.', language: 'en' };
  next.intake.instructions += '\n- When the caller asks whether they have an appointment, call check_appointment with the day they ask about.';
  next.tools.push({
    name: 'check_appointment',
    description: 'Look up whether the caller has an appointment on a given day, and at what time and with whom.',
    parameters: { type: 'object', properties: { day: { type: 'string', description: 'The day they ask about, in English' } }, required: ['day'] },
    phases: ['intake', 'waiting'],
    effect: 'read',
    timeoutMs: 3000,
    enabled: true,
    handler: { kind: 'webhook', url: `http://127.0.0.1:${hookPort}/hooks/appointment`, secret: SECRET_NAME, auth: 'hmac' },
  });
  // Publishing first, before the secret exists, must be refused; then store it and publish.
  const refused = await post<{ issues?: string[] }>('/api/packs/clinic', { body: next, note: 'should be refused' });
  check('a pack naming a secret that does not exist yet is refused', (refused.issues ?? []).some((i) => i.includes(SECRET_NAME)), refused.issues);
  const stored = await fetch(`${API}/api/secrets/${SECRET_NAME}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: HOOK_SECRET }) });
  check('the secret is stored through the API', stored.ok, stored.status);
  const listed = await (await fetch(`${API}/api/secrets`)).text();
  check('listing secrets never shows the value', listed.includes(SECRET_NAME) && !listed.includes(HOOK_SECRET), '');
  const published = await post<{ version?: number; live?: number | null; issues?: string[] }>('/api/packs/clinic', { body: next, note: 'live test: new greeting and a webhook tool' });
  check('the new version is published while call A is in progress', typeof published.version === 'number', published);
  const v2 = published.version!;
  check('it is not live yet: calls stay on the approved version until its eval passes', published.live === original.version, published);
  // Approve it the way `pnpm eval:pack` does, by recording a run. Labelled as this test's, not a
  // translation eval: the version only exists for this test and is rolled back at the end.
  const approved = await fetch(`${API}/internal/packs/clinic/evals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': process.env.INTERNAL_TOKEN ?? '' },
    body: JSON.stringify({ version: v2, passed: true, cases: 0, failures: 0, report: [{ id: 'eval:packs', passed: true, why: 'approved by the live-packs test for its own test version; not a translation eval' }] }),
  });
  const approval = (await approved.json()) as { live?: number | null };
  check('a passing eval makes it live', approval.live === v2, approval);
  await sleep(4000); // workers hear the announcement, fetch the version and render its greeting

  // --- Call B: pinned to the new version, new greeting, uses the webhook tool.
  const b = await startCall('b', seen);
  roomsUsed.push(b.room);
  check('call B is pinned to the new version', b.call.pack?.version === v2, b.call.pack);
  await until('call B greeting', () => (/welcome|never sleeps/i.test(b.caller.text()) ? true : /thanks for calling/i.test(b.caller.text()) ? false : undefined), 20_000).then((v) =>
    check('call B hears the new greeting', v === true, b.caller.text()),
  );
  await sleep(1500);
  const asked = b.caller.heard.length;
  await b.caller.say('Hola, me llamo María López. ¿Tengo una cita el jueves?');
  const hit = await until('the webhook to be called', () => hits[0], 25_000).catch(() => undefined);
  check('the webhook tool was called, with a valid signature, by pack version ' + v2, !!hit && hit.ok && hit.body.tool === 'check_appointment' && hit.body.pack.version === v2, hit?.body);
  // Only what was said after the question, and whole words: the new greeting "never sleeps" contains "lee".
  const answer = () => b.caller.heard.slice(asked).join(' ');
  const said = /\b(diez|10|lee)\b/i;
  await until('the answer', () => (said.test(answer()) ? true : undefined), 25_000).catch(() => {});
  check("the caller hears the service's answer", said.test(answer()), answer().slice(0, 200));

  // --- Call A kept its version.
  const aNow = (await json<CallView[]>('/api/calls')).find((c) => c.id === a.call.id);
  check('call A still uses the version it started with', aNow?.pack?.version === original.version, aNow?.pack);
  check("call A never heard the new greeting", !/welcome|never sleeps/i.test(a.caller.text()), a.caller.text().slice(0, 120));

  await a.caller.room.disconnect();
  await b.caller.room.disconnect();
} catch (err) {
  failures++;
  console.error(err);
} finally {
  // Leave the clinic as it was: the original version active again (the test version stays in history).
  await post('/api/packs/clinic/activate', { version: original.version }).catch(() => {});
  await fetch(`${API}/api/secrets/${SECRET_NAME}`, { method: 'DELETE' }).catch(() => {});
  for (const r of roomsUsed) await rooms.deleteRoom(r).catch(() => {});
  service.close();
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  await sleep(500);
  process.exit(failures ? 1 : 0);
}
