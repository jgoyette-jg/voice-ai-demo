import { AudioStream, type RemoteParticipant, type RemoteTrack, type Room, RoomEvent, TrackKind } from '@livekit/rtc-node';
import { SAMPLE_RATE, Sink } from '../apps/interpreter/src/bridge.ts';
import { tone } from '../apps/interpreter/src/selfTest.ts';

export async function speak(room: Room, freq: number, stop: AbortSignal): Promise<void> {
  const sink = await Sink.publish(room, `tone-${freq}`);
  const next = tone(freq);
  void (async () => {
    while (!stop.aborted) await sink.write(next());
  })().catch(() => {});
}

/** Goertzel: amplitude of one frequency. */
function level(samples: Int16Array, freq: number): number {
  const c = 2 * Math.cos((2 * Math.PI * freq) / SAMPLE_RATE);
  let a = 0;
  let b = 0;
  for (const x of samples) [a, b] = [x + c * a - b, a];
  return (2 * Math.sqrt(Math.max(0, a * a + b * b - c * a * b))) / samples.length;
}

/** Hears the room like the SIP mixer. Tracks the peak per frequency since reset. */
export class Ear {
  private peaks = new Map<number, number>();
  constructor(
    room: Room,
    private freqs: number[],
    hears: (who: RemoteParticipant) => boolean = () => true,
  ) {
    const attach = (t: RemoteTrack, who: RemoteParticipant) => {
      if (t.kind === TrackKind.KIND_AUDIO && hears(who)) void this.pump(t).catch(() => {});
    };
    room.on(RoomEvent.TrackSubscribed, (t, _pub, who) => attach(t, who));
    for (const p of room.remoteParticipants.values())
      for (const pub of p.trackPublications.values()) if (pub.track) attach(pub.track, p);
  }
  private async pump(track: RemoteTrack) {
    const reader = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 }).getReader();
    const window = new Int16Array(SAMPLE_RATE / 10);
    let fill = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      for (const s of value.data) {
        window[fill++] = s;
        if (fill < window.length) continue;
        fill = 0;
        for (const f of this.freqs) this.peaks.set(f, Math.max(this.peaks.get(f) ?? 0, level(window, f)));
      }
    }
  }
  reset() {
    this.peaks.clear();
  }
  get(freq: number) {
    return Math.round(this.peaks.get(freq) ?? 0);
  }
  toString() {
    return this.freqs.map((f) => `${f}Hz=${this.get(f)}`).join('  ');
  }
}
