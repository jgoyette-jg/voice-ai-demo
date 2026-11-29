/**
 * Outbound calls end to end, with the harness as the person (or machine) being called: queue -> gate ->
 * dial -> answering-machine detection -> greeting or voicemail -> job outcome.
 *
 * Needs `pnpm dev` running with SIM_DIAL=1 (dev only), so fictional 212-555-01xx numbers are "answered"
 * by this harness joining the room instead of ringing a phone. No real number is ever dialed here.
 *   tsx --env-file=.env eval/sim/outbound.ts
 */
import { initializeLogger, stt as sttTypes } from '@livekit/agents';
import { makeSTT } from '../../apps/interpreter/src/models.ts';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, ParticipantKind, type RemoteTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { synth } from '../models/synth.ts';

initializeLogger({ pretty: false, level: 'error' });
const API = process.env.API_URL!;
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
async function until<V>(what: string, get: () => Promise<V | undefined> | V | undefined, ms = 30_000): Promise<V> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await get();
    if (v !== undefined) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Job { id: string; callId: string | null; status: string; attempts: number; outcome: string | null; room: string | null; callState: string | null; endReason: string | null }
const jobs = async (): Promise<Job[]> => (await fetch(`${API}/api/outbound`)).json() as Promise<Job[]>;
const job = async (id: string) => (await jobs()).find((j) => j.id === id);
async function queue(phone: string, extra: Record<string, unknown> = {}): Promise<string> {
  // Hawaii: inside the calling window at almost any hour this harness is likely to run.
  const res = await fetch(`${API}/api/outbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'María López', phone, language: 'es', usState: 'HI', consent: true, reason: 'appointment_reminder', ...extra }),
  });
  if (!res.ok) throw new Error(`queue: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { jobId: string }).jobId;
}

/** The callee: joins as the SIP participant, speaks synthesized lines, transcribes what the agent says. */
class Callee {
  readonly room = new Room();
  readonly heard: Array<{ at: number; text: string }> = [];
  firstAgentAudio = 0;
  private source?: AudioSource;

  /**
   * Joins as a real SIP leg does: at dial time, ringing, with its audio track already published.
   * `answer()` then marks the call active, which is what the detector waits for.
   */
  async join(roomName: string, rate: number) {
    const token = new AccessToken(key, secret, { identity: 'callee', ttl: 600, attributes: { 'sip.callStatus': 'ringing' } });
    token.kind = 'sip';
    token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canUpdateOwnMetadata: true });
    this.room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _p, who) => {
      if (track.kind === TrackKind.KIND_AUDIO && who.kind === ParticipantKind.AGENT) void this.listen(track).catch(() => {});
    });
    await this.room.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
    await this.mic(rate);
  }
  async answer() {
    await this.room.localParticipant!.setAttributes({ 'sip.callStatus': 'active' });
  }
  private rate = 0;
  /** The microphone opens at the rate of the first audio played (voices differ). */
  private async mic(rate: number) {
    if (this.source) {
      if (rate !== this.rate) throw new Error(`mic is ${this.rate} Hz, audio is ${rate} Hz`);
      return;
    }
    this.rate = rate;
    this.source = new AudioSource(rate, 1);
    await this.room.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', this.source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
  }

  private async listen(track: RemoteTrack) {
    const stream = makeSTT({ language: 'es' }).stream();
    void (async () => {
      for await (const ev of stream) {
        const text = ev.alternatives?.[0]?.text.trim();
        if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && text) {
          this.heard.push({ at: Date.now(), text });
          console.log(`${T()}   callee heard: "${text}"`);
        }
      }
    })().catch(() => {});
    for await (const frame of new AudioStream(track, { sampleRate: 16000, numChannels: 1 })) {
      stream.pushFrame(frame);
      if (!this.firstAgentAudio && frame.data.some((s) => Math.abs(s) > 800)) this.firstAgentAudio = Date.now();
    }
  }

  async play(samples: Int16Array, rate: number) {
    await this.mic(rate);
    const n = rate / 100;
    const start = performance.now();
    for (let i = 0; i < samples.length; i += n) {
      const chunk = new Int16Array(n);
      chunk.set(samples.subarray(i, i + n));
      await this.source!.captureFrame(new AudioFrame(chunk, rate, 1, n));
      const wait = start + ((i + n) / rate) * 1000 - performance.now();
      if (wait > 0) await sleep(wait);
    }
    return Date.now();
  }
  async say(text: string) {
    const { samples, rate } = await line(text);
    const ended = await this.play(samples, rate);
    console.log(`${T()} callee said: "${text}"`);
    return ended;
  }
  async beep() {
    const rate = this.rate || 24000;
    const s = new Int16Array(rate / 2);
    for (let i = 0; i < s.length; i++) s[i] = Math.round(8000 * Math.sin((2 * Math.PI * 1000 * i) / rate));
    return this.play(s, rate);
  }
  heardSince(t: number) {
    return this.heard.filter((h) => h.at >= t).map((h) => h.text).join(' ');
  }
  agentsInRoom() {
    return [...this.room.remoteParticipants.values()].filter((p) => p.kind === ParticipantKind.AGENT).length;
  }
}

const cache = new Map<string, Awaited<ReturnType<typeof synth>>>();
async function line(text: string) {
  if (!cache.has(text)) cache.set(text, await synth('inworld/inworld-tts-2', 'Diego', 'es', text));
  return cache.get(text)!;
}
const HELLO = '¿Bueno?';
const GREETING = 'Hola, ha llamado al buzón de voz de María López. En este momento no puedo atender su llamada. Por favor, deje su nombre, su número y un breve mensaje después del tono, y le devolveré la llamada lo antes posible.';

const roomOf = (id: string) => until(`job ${id.slice(0, 8)} to be dialed`, async () => (await job(id))?.room ?? undefined, 20_000);
// 212-555-01xx: reserved for fiction; answered by this harness (SIP_DIAL simulation), never a phone.
const NUMBERS = { human: '+12125550101', voicemail: '+12125550102', silent: '+12125550103', dnc: '+12125550104' };

try {
  // --- Refused by the gate: never dialed.
  const dnc = await queue(NUMBERS.dnc, { doNotCall: true });
  const outsider = await queue('+12125550000'); // not on the allowlist, not a simulated number
  const settled = await until('the gate', async () => {
    const [a, b] = [await job(dnc), await job(outsider)];
    return a?.status === 'blocked' && b?.status === 'blocked' ? [a, b] : undefined;
  });
  const [blockedDnc, blockedOutsider] = settled as [Job, Job];
  check('do-not-call is blocked, never dialed', blockedDnc.outcome === 'on the do-not-call list' && !blockedDnc.room, blockedDnc.outcome);
  check('a number off the allowlist is blocked, never dialed', blockedOutsider.outcome === 'not on the dial allowlist' && !blockedOutsider.room, blockedOutsider.outcome);

  // --- A person answers.
  {
    const id = await queue(NUMBERS.human);
    const rate = (await line(HELLO)).rate;
    await line('Sí, soy yo.');
    const room = await roomOf(id);
    const callee = new Callee();
    await callee.join(room, rate);
    await sleep(2000); // rings
    await callee.answer();
    // A second intake for the same call: it must leave without dialing or speaking.
    const j = await job(id);
    await new AgentDispatchClient(http, key, secret).createDispatch(room, 'intake', { metadata: JSON.stringify({ callId: j?.callId, outbound: true }) });
    await sleep(800);
    const answeredAt = await callee.say(HELLO);
    await until('the greeting', () => (callee.firstAgentAudio ? true : undefined), 20_000);
    check('a person is greeted, in Spanish', true, `${callee.firstAgentAudio - answeredAt} ms after they finished "¿Bueno?"`);
    await until('the greeting to be heard', () => (/riverside|hablo con/i.test(callee.heardSince(0)) ? true : undefined), 15_000);
    await sleep(2500);
    const beforeConfirming = callee.heardSince(0);
    check('the opening asks who they are, and says nothing about why yet', /hablo con/i.test(beforeConfirming) && !/cita|jueves|resultado/i.test(beforeConfirming), beforeConfirming);
    check('the duplicate intake left: one agent in the room', callee.agentsInRoom() === 1, callee.agentsInRoom());
    const confirmed = await callee.say('Sí, soy yo.');
    await until('the reason for the call', () => (/cita|jueves/i.test(callee.heardSince(confirmed)) ? true : undefined), 20_000);
    check('once confirmed, the reason is given', true, callee.heardSince(confirmed));
    const after = await job(id);
    check('the job is done as a person reached; the call is with the AI', after?.status === 'done' && after.outcome === 'human' && after.callState === 'ai_active', after);
    await callee.room.disconnect();
    const ended = await until('the call to end', async () => ((await job(id))?.callState === 'ended' ? await job(id) : undefined), 20_000);
    check('hanging up ends the call', ended.endReason === 'caller', ended.endReason);
  }

  // --- Voicemail.
  {
    const id = await queue(NUMBERS.voicemail);
    const rate = (await line(GREETING)).rate;
    const room = await roomOf(id);
    const callee = new Callee();
    await callee.join(room, rate);
    await sleep(2000); // rings
    await callee.answer();
    await sleep(300);
    await callee.say(GREETING);
    const beepEnded = await callee.beep();
    const done = await until('the call to end', async () => ((await job(id))?.callState === 'ended' ? await job(id) : undefined), 45_000);
    await sleep(1500);
    const message = callee.heardSince(0);
    check('the message starts after the beep, not over the greeting', callee.firstAgentAudio >= beepEnded - 200, `${callee.firstAgentAudio - beepEnded} ms after the beep`);
    check('the message names the clinic and asks for a call back', /riverside/i.test(message) && /llamada|llame/i.test(message), message);
    check('the message has no name, no reason, nothing about health', !/maría|lópez|cita|jueves|resultado|laboratorio/i.test(message), message);
    check('the job is done as a voicemail left; the call ended', done.status === 'done' && done.outcome === 'voicemail' && done.endReason === 'voicemail_left', done);
    await callee.room.disconnect();
  }

  // --- Nobody answers.
  {
    const id = await queue(NUMBERS.silent);
    await roomOf(id);
    const after = await until('the attempt to settle', async () => {
      const j = await job(id);
      return j && j.status !== 'calling' ? j : undefined;
    }, 60_000);
    check('an unanswered call goes back in the queue for later', after.status === 'queued' && after.outcome === 'no_answer' && after.attempts === 1, after);
    check('its call record ended as no answer', after.callState === 'ended' && after.endReason === 'no_answer', after);
  }
} catch (err) {
  failures++;
  console.error(err);
} finally {
  const rooms = new RoomServiceClient(http, key, secret);
  for (const r of await rooms.listRooms().catch(() => [])) if (r.name.startsWith('call-out-')) await rooms.deleteRoom(r.name).catch(() => {});
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  await sleep(500);
  process.exit(failures ? 1 : 0);
}
