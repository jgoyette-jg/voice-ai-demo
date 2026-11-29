/**
 * A call waiting for a person, for testing the operator screen by hand: no phone, no models.
 * A silent SIP-kind participant holds a real LiveKit room open (so the reconciler keeps the call),
 * the call is registered and moved to "waiting for a person" with a synthetic brief, and the room stays
 * until the duration ends or the process is stopped. Then the caller leaves and the room is deleted.
 *   tsx --env-file=.env eval/sim/uiCall.ts [minutes=15] [count=1]
 * The room prefix is sim-ui-, not call-, so the intake backstop never dispatches an AI into it.
 */
import { AudioFrame, AudioSource, LocalAudioTrack, Room, RoomEvent, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';

const API = process.env.API_URL ?? 'http://127.0.0.1:8787';
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const minutes = Number(process.argv[2] ?? 15);
const count = Number(process.argv[3] ?? 1);
const internal = { 'content-type': 'application/json', 'x-internal-token': process.env.INTERNAL_TOKEN! };

const BRIEFS = [
  { reason: 'Asking about her metformin dose after a new prescription', language: 'es', facts: ['Prescribed metformin 500 mg twice a day', 'Feels dizzy after the evening dose'], openQuestions: ['Whether she took a second evening dose'] },
  { reason: 'Wants to move a Thursday appointment', language: 'en', facts: ['Appointment Thursday 10 am with Dr. Lee'], openQuestions: [] },
  { reason: 'Question about lab results', language: 'es', facts: ['Blood test last week'], openQuestions: ['Which clinic location'] },
];

async function post(path: string, body: unknown) {
  const r = await fetch(`${API}${path}`, { method: 'POST', headers: internal, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} answered ${r.status}: ${await r.text()}`);
  return r.json() as Promise<{ id: string; state?: string }>;
}

const rooms: Room[] = [];
const names: string[] = [];
async function start(i: number) {
  const name = `sim-ui-${Date.now().toString(36)}-${i}`;
  const token = new AccessToken(key, secret, { identity: `sip_ui_${i}`, ttl: (minutes + 5) * 60 });
  token.kind = 'sip';
  token.addGrant({ roomJoin: true, room: name, roomCreate: true, canPublish: true, canSubscribe: true });
  const room = new Room();
  await room.connect(url, await token.toJwt(), { autoSubscribe: false, dynacast: false });
  // A silent microphone, so the caller looks like a phone leg with audio.
  const source = new AudioSource(16000, 1);
  await room.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
  const silence = setInterval(() => void source.captureFrame(new AudioFrame(new Int16Array(160), 16000, 1, 160)).catch(() => {}), 10);
  room.once(RoomEvent.Disconnected, () => clearInterval(silence));
  rooms.push(room);
  names.push(name);

  const call = await post('/internal/calls', { room: name, direction: 'inbound' });
  await post(`/internal/calls/${call.id}/events`, { eventId: `ui-ai-${call.id}`, type: 'ai_joined' });
  const brief = BRIEFS[i % BRIEFS.length];
  const r = await post(`/internal/calls/${call.id}/events`, { eventId: `ui-req-${call.id}`, type: 'person_requested', brief });
  console.log(`call ${call.id.slice(0, 8)} is ${r.state} (room ${name})`);
}

async function stop() {
  for (const r of rooms) await r.disconnect().catch(() => {});
  const svc = new RoomServiceClient(url.replace(/^ws/, 'http'), key, secret);
  for (const n of names) await svc.deleteRoom(n).catch(() => {});
  console.log('caller left and rooms deleted');
  process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());

for (let i = 0; i < count; i++) await start(i);
console.log(`holding ${count} call(s) for ${minutes} min; stop with Ctrl+C`);
setTimeout(() => void stop(), minutes * 60_000);
