/**
 * The person (or machine) the clinic calls, for the outbound tests: joins as the SIP participant does,
 * speaks synthesized lines, and transcribes what the agent says.
 *
 * Like a phone line, its microphone never goes quiet: between utterances it sends low line noise, a
 * frame every 10 ms. A track that sends nothing after "¿Bueno?" is not what a SIP leg does,
 * and speech-to-text and the answering-machine detector decide that speech ended by hearing the silence
 * after it; with no frames, that decision came late or not at all.
 */
import { stt as sttTypes } from '@livekit/agents';
import { AudioFrame, AudioSource, AudioStream, LocalAudioTrack, ParticipantKind, type RemoteTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { AccessToken } from 'livekit-server-sdk';
import { makeSTT } from '../../apps/interpreter/src/models.ts';
import { synth } from '../models/synth.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Quiet line noise, about -60 dBFS: there, as on a real line, but nothing a detector calls speech. */
function lineNoise(n: number): Int16Array {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round((Math.random() * 2 - 1) * 30);
  return out;
}

const cache = new Map<string, Awaited<ReturnType<typeof synth>>>();
/** Once Inworld has failed, every later line uses OpenAI: one voice for the whole call. */
let fallback = false;
/** The fallback's caller voice: not 'coral', the interpreter's own fallback voice. */
const FALLBACK_VOICE = 'ash';
export const usingFallbackVoice = () => fallback;
/** A Spanish line in the caller's voice, synthesized once per text. */
export async function line(text: string, voice = 'Diego', language = 'es') {
  const key = `${fallback ? 'openai' : voice}|${language}|${text}`;
  if (!cache.has(key)) {
    if (!fallback) {
      try {
        cache.set(key, await synth('inworld/inworld-tts-2', voice, language, text));
        return cache.get(key)!;
      } catch (err) {
        fallback = true;
        console.error(`Inworld voice failed (${err instanceof Error ? err.message : err}); the caller uses OpenAI's ${FALLBACK_VOICE} voice instead`);
      }
    }
    cache.set(key, await synth('openai/gpt-4o-mini-tts', FALLBACK_VOICE, language, text));
  }
  return cache.get(key)!;
}

export class Callee {
  readonly room = new Room();
  readonly heard: Array<{ at: number; text: string }> = [];
  firstAgentAudio = 0;
  /** When the agent's audio was last loud, and when each stretch of its speech began (ms since epoch). */
  lastAgentAudio = 0;
  readonly agentSpeechStarts: number[] = [];
  private source?: AudioSource;
  private rate = 0;
  private speaking = false;
  private closed = false;

  constructor(
    private readonly creds: { url: string; key: string; secret: string },
    private readonly log: (s: string) => void = () => {},
  ) {}

  /**
   * Joins as a real SIP leg does: at dial time, ringing, with its audio track already published.
   * `answer()` then marks the call active, which is what the detector waits for.
   */
  async join(roomName: string, rate: number) {
    const token = new AccessToken(this.creds.key, this.creds.secret, { identity: 'callee', ttl: 600, attributes: { 'sip.callStatus': 'ringing' } });
    token.kind = 'sip';
    token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canUpdateOwnMetadata: true });
    this.room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _p, who) => {
      if (track.kind === TrackKind.KIND_AUDIO && who.kind === ParticipantKind.AGENT) void this.listen(track).catch(() => {});
    });
    await this.room.connect(this.creds.url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
    await this.mic(rate);
  }

  async answer() {
    await this.room.localParticipant!.setAttributes({ 'sip.callStatus': 'active' });
  }

  /** The microphone opens at the rate of the first audio played (voices differ), and then never stops. */
  private async mic(rate: number) {
    if (this.source) {
      if (rate !== this.rate) throw new Error(`mic is ${this.rate} Hz, audio is ${rate} Hz`);
      return;
    }
    this.rate = rate;
    this.source = new AudioSource(rate, 1);
    await this.room.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('mic', this.source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
    void this.noise();
  }

  /** Line noise in real time whenever nothing else is being said. */
  private async noise() {
    const n = this.rate / 100;
    let next = performance.now();
    while (!this.closed) {
      if (!this.speaking) await this.source!.captureFrame(new AudioFrame(lineNoise(n), this.rate, 1, n)).catch(() => {});
      next += 10;
      const wait = next - performance.now();
      if (wait > 0) await sleep(wait);
      else next = performance.now();
    }
  }

  private async listen(track: RemoteTrack) {
    const stream = makeSTT({ language: 'es' }).stream();
    void (async () => {
      for await (const ev of stream) {
        const text = ev.alternatives?.[0]?.text.trim();
        if (ev.type === sttTypes.SpeechEventType.FINAL_TRANSCRIPT && text) {
          this.heard.push({ at: Date.now(), text });
          this.log(`  callee heard: "${text}"`);
        }
      }
    })().catch(() => {});
    for await (const frame of new AudioStream(track, { sampleRate: 16000, numChannels: 1 })) {
      stream.pushFrame(frame);
      if (frame.data.some((s) => Math.abs(s) > 800)) {
        const now = Date.now();
        if (!this.firstAgentAudio) this.firstAgentAudio = now;
        if (now - this.lastAgentAudio > 600) this.agentSpeechStarts.push(now); // a new stretch of speech
        this.lastAgentAudio = now;
      }
    }
  }

  /** Plays audio in real time in place of the line noise; returns when it ended (ms since epoch). */
  async play(samples: Int16Array, rate: number) {
    await this.mic(rate);
    this.speaking = true;
    try {
      const n = rate / 100;
      const start = performance.now();
      for (let i = 0; i < samples.length; i += n) {
        const chunk = new Int16Array(n);
        chunk.set(samples.subarray(i, i + n));
        await this.source!.captureFrame(new AudioFrame(chunk, rate, 1, n));
        const wait = start + ((i + n) / rate) * 1000 - performance.now();
        if (wait > 0) await sleep(wait);
      }
    } finally {
      this.speaking = false;
    }
    return Date.now();
  }

  async say(text: string, voice?: string, language?: string) {
    const { samples, rate } = await line(text, voice, language);
    const ended = await this.play(samples, rate);
    this.log(`callee said: "${text}"`);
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

  async hangUp() {
    this.closed = true;
    await this.room.disconnect();
  }
}
