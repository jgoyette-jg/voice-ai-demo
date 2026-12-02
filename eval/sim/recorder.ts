/**
 * Records every call to local WAV files, one per audio track, for testing (no cloud storage).
 *
 *   CALL_RECORDER=1 pnpm dev          (lets the recorder past the operator's and interpreter's locks)
 *   pnpm record:calls                 (in another terminal)
 *
 * Watches LiveKit for call rooms, joins each as a hidden participant named 'recorder' that publishes
 * nothing, and writes recordings/<room>/<participant>-<track>.wav: the caller's line, the operator's
 * mic, the interpreter's Spanish output to the caller (to-customer) and its English output to the
 * operator (to-operator), and the AI intake. Every file starts at the moment the recorder joined, and
 * silences are kept, so the files of one call line up when played side by side.
 *
 * The planned production version is LiveKit Egress to encrypted storage, with consent (docs/prd.md).
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { AudioStream, type RemoteParticipant, type RemoteTrack, Room, RoomEvent, TrackKind } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';

const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const rooms = new RoomServiceClient(url.replace(/^ws/, 'http'), key, secret);
const RATE = 48_000;
const PREFIXES = (process.env.RECORD_ROOMS ?? 'call-').split(',');
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${s}`);
const safe = (s: string) => s.replace(/[^\w.+-]/g, '_');

/** A mono 16-bit WAV written as it plays, padded with silence so it stays on the room's clock. */
class Wav {
  private fd: number;
  private samples = 0;
  constructor(
    readonly path: string,
    private readonly startedAt: number,
  ) {
    this.fd = openSync(path, 'w');
    writeSync(this.fd, Buffer.alloc(44)); // header written on close, once the length is known
  }
  write(data: Int16Array): void {
    // Where this audio belongs on the room's clock: fill any gap (nobody speaking, track not sending).
    const due = Math.round(((Date.now() - this.startedAt) / 1000) * RATE) - data.length;
    if (due - this.samples > RATE / 10) this.pad(due - this.samples);
    writeSync(this.fd, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    this.samples += data.length;
  }
  private pad(n: number): void {
    writeSync(this.fd, Buffer.alloc(n * 2));
    this.samples += n;
  }
  close(): number {
    const bytes = this.samples * 2;
    const h = Buffer.alloc(44);
    h.write('RIFF', 0);
    h.writeUInt32LE(36 + bytes, 4);
    h.write('WAVEfmt ', 8);
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20); // PCM
    h.writeUInt16LE(1, 22); // mono
    h.writeUInt32LE(RATE, 24);
    h.writeUInt32LE(RATE * 2, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write('data', 36);
    h.writeUInt32LE(bytes, 40);
    writeSync(this.fd, h, 0, 44, 0);
    closeSync(this.fd);
    return this.samples / RATE;
  }
}

const recording = new Set<string>();
const live = new Set<Room>();

async function record(name: string): Promise<void> {
  recording.add(name);
  const dir = `recordings/${safe(name)}`;
  mkdirSync(dir, { recursive: true });
  const token = new AccessToken(key, secret, { identity: 'recorder', ttl: 4 * 3600 });
  token.addGrant({ roomJoin: true, room: name, canPublish: false, canPublishData: false, canSubscribe: true, hidden: true });
  const room = new Room();
  const startedAt = Date.now();
  const files: Wav[] = [];
  room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub, who: RemoteParticipant) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    const wav = new Wav(`${dir}/${safe(who.identity)}-${safe(pub.name || pub.sid || 'audio')}.wav`, startedAt);
    files.push(wav);
    log(`${name}: recording ${who.identity} / ${pub.name}`);
    void (async () => {
      for await (const frame of new AudioStream(track, { sampleRate: RATE, numChannels: 1 })) wav.write(frame.data);
    })().catch(() => {});
  });
  room.on(RoomEvent.Disconnected, () => {
    for (const f of files) log(`${name}: saved ${f.path} (${f.close().toFixed(1)} s)`);
    recording.delete(name);
  });
  live.add(room);
  room.on(RoomEvent.Disconnected, () => live.delete(room));
  await room.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  log(`${name}: joined, writing to ${dir}/`);
}

log(`watching for rooms starting ${PREFIXES.join(' or ')}; Ctrl+C to stop`);
const seen = new Set<string>();
const poll = async () => {
  try {
    for (const r of await rooms.listRooms()) {
      if (!PREFIXES.some((p) => r.name.startsWith(p)) || seen.has(r.name)) continue;
      seen.add(r.name);
      void record(r.name).catch((err) => log(`${r.name}: could not record (${err instanceof Error ? err.message : err})`));
    }
  } catch (err) {
    log(`could not list rooms (${err instanceof Error ? err.message : err})`);
  }
};
setInterval(() => void poll(), 1500);
void poll();
// Leave every room first: that closes each file and writes its WAV header.
process.on('SIGINT', () => {
  log('stopping');
  void Promise.all([...live].map((r) => r.disconnect().catch(() => {}))).finally(() => setTimeout(() => process.exit(0), 300));
});
