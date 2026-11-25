import { AudioStream, type RemoteParticipant, type RemoteTrack, type Room, RoomEvent, TrackKind } from '@livekit/rtc-node';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SAMPLE_RATE } from '../apps/interpreter/src/bridge.ts';

/**
 * Records everything heard in a room, mixed, positioned on a shared clock so two tapes line up.
 * Each track is laid down contiguously and re-anchored only after a gap, so network jitter does not
 * insert clicks that were never there.
 */
export class Tape {
  private mix = new Float32Array(SAMPLE_RATE * 180);
  private end = 0;
  readonly notes: Array<{ t: number; what: string }> = [];

  constructor(
    room: Room,
    readonly t0: number,
    hears: (who: RemoteParticipant) => boolean = () => true,
  ) {
    const attach = (t: RemoteTrack, who: RemoteParticipant) => {
      if (t.kind !== TrackKind.KIND_AUDIO || !hears(who)) return;
      this.notes.push({ t: (Date.now() - t0) / 1000, what: 'track started' });
      void this.pump(t).catch(() => {});
    };
    room.on(RoomEvent.TrackSubscribed, (t, _pub, who) => attach(t, who));
    for (const p of room.remoteParticipants.values())
      for (const pub of p.trackPublications.values()) if (pub.track) attach(pub.track, p);
  }

  private async pump(track: RemoteTrack) {
    const reader = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 }).getReader();
    let at = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const now = Math.round(((Date.now() - this.t0) / 1000) * SAMPLE_RATE) - value.samplesPerChannel;
      if (at < 0 || Math.abs(now - at) > SAMPLE_RATE / 2) {
        if (at >= 0) this.notes.push({ t: now / SAMPLE_RATE, what: 're-anchored (delivery gap over 0.5 s)' });
        at = now;
      }
      for (let i = 0; i < value.samplesPerChannel; i++) {
        const j = at + i;
        if (j >= 0 && j < this.mix.length) this.mix[j]! += value.data[i]!;
      }
      at += value.samplesPerChannel;
      this.end = Math.max(this.end, Math.min(at, this.mix.length));
    }
  }

  save(path: string): void {
    const header = Buffer.alloc(44);
    const bytes = this.end * 2;
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + bytes, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(SAMPLE_RATE * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(bytes, 40);
    const pcm = Int16Array.from(this.mix.subarray(0, this.end), (x) => Math.max(-32768, Math.min(32767, x)));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.concat([header, Buffer.from(pcm.buffer)]));
  }
}
