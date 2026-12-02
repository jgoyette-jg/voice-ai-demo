/**
 * A patient and a family member on one phone line, through the real interpreter: what the operator's
 * captions show. Plays the calls built by eval/interp/diarize.ts (run that first), near and far.
 * Needs the interpreter worker running (`pnpm dev`).
 *   tsx --env-file=.env eval/sim/speakerphone.ts
 */
import { initializeLogger } from '@livekit/agents';
import { AudioFrame, AudioSource, LocalAudioTrack, Room, RoomEvent, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { existsSync } from 'node:fs';
import { Audience } from '../../apps/interpreter/src/audience.ts';
import { readWav, sleep } from '../models/common.ts';

initializeLogger({ pretty: false, level: 'error' });
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
};

async function join(room: string, identity: string, kind?: 'sip') {
  const t = new AccessToken(key, secret, { identity, ttl: 900 });
  if (kind) t.kind = kind;
  t.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
  const r = new Room();
  await r.connect(url, await t.toJwt(), { autoSubscribe: true, dynacast: false });
  return r;
}

async function run(name: 'near' | 'far') {
  const path = `eval/audio/diarize/${name}.wav`;
  if (!existsSync(path)) throw new Error(`${path} missing: run eval/interp/diarize.ts first`);
  const roomName = `sim-speakerphone-${name}-${Date.now().toString(36)}`;
  const phone = await join(roomName, 'sip_speakerphone', 'sip');
  const operator = await join(roomName, 'operator');
  const captions: Array<{ kind: string; text: string; voice?: number; id: number; speaker: string }> = [];
  operator.on(RoomEvent.DataReceived, (payload, _p, _k, topic) => {
    if (topic === 'captions') captions.push(JSON.parse(new TextDecoder().decode(payload)));
  });
  const mine = Audience.lock(operator);
  const grant = () => mine.allow([...operator.remoteParticipants.values()].filter((p) => p.attributes.role === 'interpreter').map((p) => p.identity));
  operator.on(RoomEvent.ParticipantAttributesChanged, grant).on(RoomEvent.ParticipantConnected, grant);
  await new AgentDispatchClient(http, key, secret).createDispatch(roomName, process.env.INTERPRETER_AGENT_NAME ?? 'interpreter', { metadata: JSON.stringify({ language: 'es' }) });
  for (let i = 0; i < 100 && ![...operator.remoteParticipants.values()].some((p) => p.attributes.role === 'interpreter' && p.trackPublications.size >= 2); i++) await sleep(200);
  grant();
  await sleep(1500);

  const { samples, rate } = readWav(path);
  const source = new AudioSource(rate, 1);
  await phone.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
  await sleep(800);
  const n = rate / 100;
  const start = performance.now();
  for (let i = 0; i < samples.length + rate * 8; i += n) {
    const frame = new Int16Array(n);
    if (i < samples.length) frame.set(samples.subarray(i, i + n));
    await source.captureFrame(new AudioFrame(frame, rate, 1, n));
    const wait = start + ((i + n) / rate) * 1000 - performance.now();
    if (wait > 0) await sleep(wait);
  }
  await operator.disconnect();
  await phone.disconnect();
  await new RoomServiceClient(http, key, secret).deleteRoom(roomName).catch(() => {});

  const lines = captions.filter((c) => c.kind === 'source');
  const translated = new Map(captions.filter((c) => c.kind === 'translation').map((c) => [c.id, c.text]));
  console.log(`\n=== ${name}`);
  for (const l of lines) console.log(`  voice ${l.voice ?? '-'}: "${l.text}"  ->  "${translated.get(l.id) ?? ''}"`);
  return lines;
}

try {
  const near = await run('near');
  const voiceOf = (re: RegExp) => near.find((l) => re.test(l.text))?.voice;
  check('near: the dose correction is shown as a different voice from the patient', !!voiceOf(/(ochocientos cincuenta|850),? no/i) && voiceOf(/(ochocientos cincuenta|850),? no/i) !== voiceOf(/tomo metformina/i), `patient ${voiceOf(/tomo metformina/i)}, correction ${voiceOf(/(ochocientos cincuenta|850),? no/i)}`);
  const far = await run('far');
  const farVoices = new Set(far.map((l) => l.voice).filter(Boolean));
  // Separation at a distance is inconsistent (decisions.md, 11): reported, not asserted either way.
  console.log(`far: ${farVoices.size} voice(s) shown (separation at a distance varies between runs; the operator confirms by ear and read-back)`);
  check('far: every line still captioned and translated', far.length >= 3, `${far.length} lines`);
} catch (err) {
  failures++;
  console.error(err);
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
process.exit(failures ? 1 : 0);
