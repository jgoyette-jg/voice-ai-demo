/**
 * A waiting Spanish call for the operator screen: it appears in the queue, and once someone claims it
 * in the browser the simulated caller speaks a few lines, so captions and the latency panel fill in.
 * Needs `pnpm dev`. Ends the call when done.
 *   tsx --env-file=.env eval/sim/panelDemo.ts
 */
import { initializeLogger } from '@livekit/agents';
import { AudioFrame, AudioSource, LocalAudioTrack, Room, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken } from 'livekit-server-sdk';
import { synth } from '../models/synth.ts';
import { signInAs } from './session.ts';

initializeLogger({ pretty: false, level: 'error' });
const API = process.env.API_URL!;
// The desk's /api is per org (docs/decisions.md, 21): this runs as ana, the clinic org, as the desk sees it.
await signInAs('ana');
const internal = { 'content-type': 'application/json', 'x-internal-token': process.env.INTERNAL_TOKEN! };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const post = async (path: string, body: object) => {
  const r = await fetch(`${API}${path}`, { method: 'POST', headers: internal, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
};
const LINES = [
  'Buenas tardes. Tomo metformina de quinientos miligramos dos veces al día.',
  'Desde el lunes me siento mareada por la tarde.',
  '¿Debo tomarla con la comida o antes?',
];

const room = `call-panel-${Date.now().toString(36)}`;
const { id } = (await post('/internal/calls', { room })) as { id: string };
await post(`/internal/calls/${id}/events`, { eventId: 'ai-joined', type: 'ai_joined' });
await post(`/internal/calls/${id}/events`, {
  eventId: 'person-requested',
  type: 'person_requested',
  brief: { reason: 'Dizziness on metformin', language: 'es', facts: ['metformin 500 mg twice a day', 'dizzy in the afternoons since Monday'], openQuestions: ['take with food?'] },
});
const token = new AccessToken(process.env.LIVEKIT_API_KEY!, process.env.LIVEKIT_API_SECRET!, { identity: 'sip_panel', ttl: 900 });
token.kind = 'sip';
token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
const phone = new Room();
await phone.connect(process.env.LIVEKIT_URL!, await token.toJwt(), { autoSubscribe: true, dynacast: false });
console.log(`call ${id.slice(0, 8)} is waiting in the queue: claim it on the operator screen`);

const state = async () => (((await (await fetch(`${API}/api/calls`)).json()) as Array<{ id: string; state: string }>).find((c) => c.id === id)?.state);
for (let i = 0; i < 600 && (await state()) !== 'live'; i++) await sleep(500);
console.log('live: the caller starts talking');
await sleep(2500);

let source: AudioSource | undefined;
for (const line of LINES) {
  const { samples, rate } = await synth('inworld/inworld-tts-2', 'Diego', 'es', line);
  if (!source) {
    source = new AudioSource(rate, 1);
    await phone.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
    await sleep(500);
  }
  const n = rate / 100;
  const start = performance.now();
  for (let i = 0; i < samples.length + rate * 5; i += n) {
    const frame = new Int16Array(n);
    if (i < samples.length) frame.set(samples.subarray(i, i + n));
    await source.captureFrame(new AudioFrame(frame, rate, 1, n));
    const wait = start + ((i + n) / rate) * 1000 - performance.now();
    if (wait > 0) await sleep(wait);
  }
  console.log(`said: ${line}`);
}
await sleep(Number(process.env.HOLD_MS ?? 20_000)); // time to look at the screen
await phone.disconnect();
console.log('caller hung up');
process.exit(0);
