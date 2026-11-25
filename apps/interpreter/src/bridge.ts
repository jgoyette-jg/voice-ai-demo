import {
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type AudioFrame,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from '@livekit/rtc-node';

export const SAMPLE_RATE = 48_000;
export const OPERATOR = 'operator';

/** Until the API assigns rooms, Room B is named after Room A. */
export const deskRoomFor = (roomA: string) => roomA.replace(/^(call-)?/, 'desk-');

/** Publishes audio into one room. */
export class Sink {
  private constructor(readonly source: AudioSource) {}

  static async publish(room: Room, name: string): Promise<Sink> {
    const source = new AudioSource(SAMPLE_RATE, 1);
    const track = LocalAudioTrack.createAudioTrack(name, source);
    const options = new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE });
    await room.localParticipant!.publishTrack(track, options);
    return new Sink(source);
  }

  write(frame: AudioFrame): Promise<void> {
    return this.source.captureFrame(frame);
  }
}

/**
 * Calls `onFrames` for each audio track a participant publishes, aborting when that track goes
 * away. Survives reconnects and republished tracks. Returns a function that stops listening.
 */
export function listen(
  room: Room,
  identity: string,
  onFrames: (frames: AsyncIterable<AudioFrame>, signal: AbortSignal) => Promise<void>,
): () => void {
  const active = new Map<string, AbortController>();

  const start = (track: RemoteTrack, pub: RemoteTrackPublication, who: RemoteParticipant) => {
    const sid = pub.sid;
    if (who.identity !== identity || track.kind !== TrackKind.KIND_AUDIO || !sid || active.has(sid)) return;
    const abort = new AbortController();
    active.set(sid, abort);
    void pump(track, abort.signal, onFrames)
      .catch((err: unknown) => {
        if (!abort.signal.aborted) console.error(`listen(${identity}) failed`, err);
      })
      .finally(() => {
        if (active.get(sid) === abort) active.delete(sid);
      });
  };
  const stop = (_track: RemoteTrack, pub: RemoteTrackPublication) => {
    if (!pub.sid) return;
    active.get(pub.sid)?.abort();
    active.delete(pub.sid);
  };

  room.on(RoomEvent.TrackSubscribed, start);
  room.on(RoomEvent.TrackUnsubscribed, stop);
  for (const who of room.remoteParticipants.values()) {
    for (const pub of who.trackPublications.values()) if (pub.track) start(pub.track, pub, who);
  }

  return () => {
    room.off(RoomEvent.TrackSubscribed, start);
    room.off(RoomEvent.TrackUnsubscribed, stop);
    for (const abort of active.values()) abort.abort();
    active.clear();
  };
}

async function pump(
  track: RemoteTrack,
  signal: AbortSignal,
  onFrames: (frames: AsyncIterable<AudioFrame>, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const reader = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 }).getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await onFrames(
      (async function* () {
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
        }
      })(),
      signal,
    );
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export interface Leg {
  from: Room;
  speaker: string;
  to: Room;
  trackName: string;
  /** Turns heard frames into spoken frames. Defaults to passthrough. */
  process?: (frames: AsyncIterable<AudioFrame>, signal: AbortSignal) => AsyncIterable<AudioFrame>;
}

/** One direction of the bridge. The only path by which audio crosses between rooms. */
export async function runLeg({ from, speaker, to, trackName, process = (f) => f }: Leg): Promise<() => void> {
  const sink = await Sink.publish(to, trackName);
  return listen(from, speaker, async (frames, signal) => {
    for await (const frame of process(frames, signal)) await sink.write(frame);
  });
}
