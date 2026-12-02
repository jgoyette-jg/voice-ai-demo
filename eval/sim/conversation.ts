/**
 * A Spanish-speaking caller without a phone: speaks synthesized lines into a call room, hears the
 * intake through speech-to-text, and measures how long the agent takes to start answering.
 * Needs `pnpm api`, `pnpm intake` and `pnpm interpreter` running.
 *   tsx --env-file=.env eval/sim/conversation.ts
 */
import { initializeLogger, stt as sttTypes } from '@livekit/agents';
import { makeSTT } from '../../apps/interpreter/src/models.ts';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, ParticipantKind, type RemoteTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { synth } from '../models/synth.ts';
import { signIn } from './session.ts';

initializeLogger({ pretty: false, level: 'error' });
const API = process.env.API_URL!;
// The desk's /api is per org (docs/decisions.md, 21): this runs as ana, the clinic org, as the desk sees it.
await signIn();
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const T = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failures++;
  console.log(`${T()} ${ok ? 'PASS' : 'FAIL'}  ${name}  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
};
interface Call { id: string; state: string; brief: { language: string; reason: string; facts: string[] } | null }
const calls = async () => (await (await fetch(`${API}/api/calls`)).json()) as Call[];
const post = (path: string, body: object) => fetch(`${API}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function until<T>(what: string, get: () => Promise<T | undefined> | T | undefined, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await get();
    if (v !== undefined) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const roomName = `call-sim-${Date.now().toString(36)}`;
const token = new AccessToken(key, secret, { identity: 'sip_sim', ttl: 900 });
token.kind = 'sip';
token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
const phone = new Room();
const rooms = new RoomServiceClient(http, key, secret);

// What the caller hears from the agent: transcribed, and timed from its first loud sample.
const heard: Array<{ at: number; text: string }> = [];
let lastAgentAudioAt = 0;
let firstAudioAfter = (_t: number) => 0;
const audioStarts: number[] = [];
async function listen(track: RemoteTrack) {
  const stt = makeSTT({ language: 'multi' });
  const stream = stt.stream();
  void (async () => {
    for await (const ev of stream) {
      if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && ev.alternatives?.[0]?.text.trim()) {
        heard.push({ at: Date.now(), text: ev.alternatives[0].text.trim() });
        console.log(`${T()}   agent said: "${ev.alternatives[0].text.trim()}"`);
      }
    }
  })().catch(() => {});
  let silentSince = Date.now();
  for await (const frame of new AudioStream(track, { sampleRate: 16000, numChannels: 1 })) {
    stream.pushFrame(frame);
    let peak = 0;
    for (const s of frame.data) peak = Math.max(peak, Math.abs(s));
    const now = Date.now();
    if (peak > 800) {
      if (now - lastAgentAudioAt > 600) audioStarts.push(now); // a new stretch of agent speech
      lastAgentAudioAt = now;
    } else if (peak < 200) silentSince = now;
  }
  void silentSince;
}
firstAudioAfter = (t: number) => audioStarts.find((s) => s > t) ?? 0;

let source: AudioSource | undefined;
async function say(text: string): Promise<number> {
  const { samples, rate } = await synth('inworld/inworld-tts-2', 'Diego', 'es', text);
  source ??= new AudioSource(rate, 1);
  const n = rate / 100;
  const start = performance.now();
  for (let i = 0; i < samples.length; i += n) {
    const chunk = new Int16Array(n);
    chunk.set(samples.subarray(i, i + n));
    await source.captureFrame(new AudioFrame(chunk, rate, 1, n));
    const due = start + ((i + n) / rate) * 1000;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
  }
  console.log(`${T()} caller said: "${text}"`);
  return Date.now();
}

let operator: Room | undefined;
try {
  await phone.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  phone.on(RoomEvent.TrackSubscribed, (track, _pub, who) => {
    if (track.kind === TrackKind.KIND_AUDIO && who.kind === ParticipantKind.AGENT) void listen(track).catch(() => {});
  });
  // Publish the caller's microphone first: that is what answers a real SIP call.
  const warm = await synth('inworld/inworld-tts-2', 'Diego', 'es', 'Hola.');
  source = new AudioSource(warm.rate, 1);
  await phone.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
  await new AgentDispatchClient(http, key, secret).createDispatch(roomName, 'intake');
  console.log(`${T()} calling from ${roomName}`);

  await until('the greeting', () => (heard.some((h) => /riverside|clinic|cl[ií]nica/i.test(h.text)) ? true : undefined), 20_000);
  check('heard the greeting', true);
  await until('the greeting to end', () => (Date.now() - lastAgentAudioAt > 1200 ? true : undefined), 15_000);
  const greeting = heard.map((h) => h.text).join(' ');
  check('the Spanish part of the greeting is intelligible', /espa[nñ]ol/i.test(greeting), greeting);

  // Turn 1: a Spanish request with a dose in it.
  const ended1 = await say('Hola, necesito hablar con una enfermera. Tomo metformina de quinientos miligramos y me siento mareada.');
  const offered = await until('the call to be offered', async () => (await calls()).find((c) => c.state === 'offered'), 25_000);
  const reply1 = await until('the agent to answer', () => firstAudioAfter(ended1) || undefined, 15_000);
  check('turn latency: end of caller speech to first agent audio', reply1 - ended1 < 2500, `${reply1 - ended1} ms`);
  await until('the reply to end', () => (Date.now() - lastAgentAudioAt > 1500 ? true : undefined), 15_000);
  const brief = (await calls()).find((c) => c.id === offered.id)?.brief;
  check('summary reached the desk in Spanish', brief?.language === 'es', brief);
  check('the dose survived into the summary', /500|quinientos/i.test(JSON.stringify(brief?.facts ?? [])), brief?.facts);
  // Wait for the words, not the silence: a short reply ("Gracias.") followed by the pause while the
  // model calls request_person looks ended before this side's speech-to-text has finished it.
  await until('a transcript of the reply', () => (heard.some((h) => h.at > ended1) ? true : undefined), 10_000);
  const reply1Text = heard.filter((h) => h.at > ended1).map((h) => h.text).join(' ');
  check('agent answered in Spanish', /[áéíóúñ]|\b(un|una|le|su|enfermera|momento|espere|alguien)\b/i.test(reply1Text), reply1Text);
  check('agent did not claim the connection failed', !/problema|no pude|no puedo conectar/i.test(reply1Text), reply1Text);

  // Turn 2: chat while waiting; the agent must not ask for a person again.
  const ended2 = await say('¿Cuánto tiempo tengo que esperar?');
  const reply2 = await until('the agent to answer again', () => firstAudioAfter(ended2) || undefined, 15_000);
  check('turn latency, second turn', reply2 - ended2 < 2500, `${reply2 - ended2} ms`);
  await until('the reply to end', () => (Date.now() - lastAgentAudioAt > 1500 ? true : undefined), 15_000);

  // A person claims it: the intake says the bridging line and leaves; the interpreter takes over.
  const claimed = await post(`/api/calls/${offered.id}/claim`, { operatorId: 'ana' });
  const { url: lkUrl, token: opToken } = (await claimed.json()) as { url: string; token: string };
  operator = new Room();
  await operator.connect(lkUrl, opToken, { autoSubscribe: true, dynacast: false });
  const claimedAt = Date.now();
  await until('live', async () => ((await calls()).find((c) => c.id === offered.id)?.state === 'live' ? true : undefined), 30_000);
  check('interpreter live after the claim', true, `${Date.now() - claimedAt} ms`);
  await until('the intake to leave', () => ([...phone.remoteParticipants.values()].some((p) => p.attributes.role === 'intake') ? undefined : true), 15_000);
  check('intake left after the handoff', true, `${Date.now() - claimedAt} ms after the claim`);
  const bridging = heard.filter((h) => h.at > claimedAt).map((h) => h.text).join(' ');
  check('caller heard the bridging line in Spanish', /comunic|encontr|conect/i.test(bridging), bridging);
  check('the call is still up for the caller', phone.isConnected && (await rooms.listRooms([roomName])).length === 1);

  await post(`/api/calls/${offered.id}/hangup`, { operatorId: 'ana' });
  await until('room gone', async () => ((await rooms.listRooms([roomName])).length === 0 ? true : undefined), 15_000);
  check('hang up ends the call', true);
} catch (err) {
  failures++;
  console.error(err);
} finally {
  await operator?.disconnect().catch(() => {});
  await phone.disconnect().catch(() => {});
  await rooms.deleteRoom(roomName).catch(() => {});
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  await sleep(800);
  process.exit(failures ? 1 : 0);
}
