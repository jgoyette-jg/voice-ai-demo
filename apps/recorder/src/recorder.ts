/**
 * The call recorder: records every call to one local stereo WAV, recordings/<room>.wav (testing only;
 * no cloud storage yet).
 *
 *   pnpm dev --record          runs it with the rest of the desk, and sets CALL_RECORDER=1 so the
 *                              operator's, intake's and interpreter's audio locks let it listen
 *   pnpm record:calls          on its own, next to a desk started with CALL_RECORDER=1
 *
 * Watches LiveKit for call rooms and joins each as a hidden participant named 'recorder' that publishes
 * nothing. While the call runs, each audio track goes to a raw part in recordings/<room>.parts/, padded
 * with silence so every part stays on the room's clock. When the call ends (the API deletes its room)
 * the parts are mixed into the one file, left channel the caller's side and right the operator's
 * (mix.ts), and deleted. Parts left by a crash are finished the next time it starts.
 *
 * The planned production version is LiveKit Egress to encrypted storage, with consent (docs/prd.md).
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { AudioStream, ParticipantKind, type RemoteParticipant, type RemoteTrack, Room, RoomEvent, TrackKind } from '@livekit/rtc-node';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { type Channel, channelOf, mixToStereo, RATE } from './mix.ts';

const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const rooms = new RoomServiceClient(url.replace(/^ws/, 'http'), key, secret);
const DIR = process.env.RECORDINGS_DIR ?? 'recordings';
const PREFIXES = (process.env.RECORD_ROOMS ?? 'call-').split(',');
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${s}`);
const safe = (s: string) => s.replace(/[^\w.+-]/g, '_');
const MANIFEST = 'parts.jsonl';

/** One track's raw mono 16-bit audio as it plays, padded with silence so it stays on the room's clock. */
class Part {
  private fd: number;
  private samples = 0;
  constructor(
    readonly path: string,
    private readonly startedAt: number,
  ) {
    this.fd = openSync(path, 'w');
  }
  write(data: Int16Array): void {
    // Where this audio belongs on the room's clock: fill any gap (nobody speaking, track not sending).
    const due = Math.round(((Date.now() - this.startedAt) / 1000) * RATE) - data.length;
    if (due - this.samples > RATE / 10) {
      writeSync(this.fd, Buffer.alloc((due - this.samples) * 2));
      this.samples = due;
    }
    writeSync(this.fd, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    this.samples += data.length;
  }
  close(): void {
    closeSync(this.fd);
  }
}

/** Mixes a call's parts into recordings/<room>.wav and deletes them. */
function finish(partsDir: string, out: string): void {
  const manifest = join(partsDir, MANIFEST);
  const parts = existsSync(manifest)
    ? readFileSync(manifest, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { file: string; channel: Channel; who: string })
        .filter((p) => existsSync(join(partsDir, p.file)))
    : [];
  if (!parts.length) {
    rmSync(partsDir, { recursive: true, force: true });
    log(`${out}: nothing was heard; no file`);
    return;
  }
  const seconds = mixToStereo(parts.map((p) => ({ path: join(partsDir, p.file), channel: p.channel })), out);
  rmSync(partsDir, { recursive: true, force: true });
  const side = (c: Channel) => parts.filter((p) => p.channel === c || p.channel === 'both').map((p) => p.who).join(', ') || 'nobody';
  log(`saved ${out} (${seconds.toFixed(1)} s); left: ${side('left')}; right: ${side('right')}`);
}

const live = new Map<Room, () => void>();

async function record(name: string): Promise<void> {
  const partsDir = join(DIR, `${safe(name)}.parts`);
  const out = join(DIR, `${safe(name)}.wav`);
  mkdirSync(partsDir, { recursive: true });
  const token = new AccessToken(key, secret, { identity: 'recorder', ttl: 4 * 3600 });
  token.addGrant({ roomJoin: true, room: name, canPublish: false, canPublishData: false, canSubscribe: true, hidden: true });
  const room = new Room();
  const startedAt = Date.now();
  const parts: Part[] = [];
  room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub, who: RemoteParticipant) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    const trackName = pub.name || pub.sid || 'audio';
    const channel = channelOf({ identity: who.identity, sip: who.kind === ParticipantKind.SIP, trackName });
    const file = `${parts.length + 1}-${safe(who.identity)}-${safe(trackName)}.pcm`;
    const part = new Part(join(partsDir, file), startedAt);
    parts.push(part);
    appendFileSync(join(partsDir, MANIFEST), `${JSON.stringify({ file, channel, who: `${who.identity}/${trackName}` })}\n`);
    log(`${name}: recording ${who.identity} / ${trackName} (${channel})`);
    void (async () => {
      for await (const frame of new AudioStream(track, { sampleRate: RATE, numChannels: 1 })) part.write(frame.data);
    })().catch(() => {});
  });
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    for (const p of parts) p.close();
    live.delete(room);
    try {
      finish(partsDir, out);
    } catch (err) {
      log(`${name}: could not finish the recording; parts kept in ${partsDir} (${err instanceof Error ? err.message : err})`);
    }
  };
  room.on(RoomEvent.Disconnected, end);
  live.set(room, end);
  await room.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
  log(`${name}: joined; the call will be saved as ${out}`);
}

// Parts left by a recorder that died mid-call: finish them now, so every call ends as one file.
mkdirSync(DIR, { recursive: true });
for (const d of readdirSync(DIR).filter((d) => d.endsWith('.parts'))) {
  log(`finishing ${d}, left by an earlier run`);
  finish(join(DIR, d), join(DIR, d.replace(/\.parts$/, '.wav')));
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
const timer = setInterval(() => void poll(), 1500);
void poll();
// Stopping mid-call still leaves one file per call: finish each, then leave.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log('stopping');
    clearInterval(timer);
    const rooms = [...live.keys()];
    for (const end of [...live.values()]) end();
    void Promise.all(rooms.map((r) => r.disconnect().catch(() => {}))).finally(() => process.exit(0));
  });
}
