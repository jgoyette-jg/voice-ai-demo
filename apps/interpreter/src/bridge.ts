import {
  AudioSource,
  AudioStream,
  ConnectionState,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type AudioFrame,
  type FrameProcessor,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  ParticipantKind,
} from '@livekit/rtc-node';

export const SAMPLE_RATE = 48_000;
export const OPERATOR = 'operator';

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
 * `trackName`: only the track of that name, for a participant publishing more than one (an in-person
 * tablet publishes staff-mic and patient-mic).
 */
export function listen(
  room: Room,
  identity: string,
  onFrames: (frames: AsyncIterable<AudioFrame>, signal: AbortSignal) => Promise<void>,
  filter?: () => FrameProcessor<AudioFrame>,
  trackName?: string,
): () => void {
  const active = new Map<string, AbortController>();

  const start = (track: RemoteTrack, pub: RemoteTrackPublication, who: RemoteParticipant) => {
    const sid = pub.sid;
    if (who.identity !== identity || track.kind !== TrackKind.KIND_AUDIO || !sid || active.has(sid)) return;
    if (trackName !== undefined && pub.name !== trackName) return;
    const abort = new AbortController();
    active.set(sid, abort);
    void pump(track, abort.signal, onFrames, filter?.())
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
  const stopResubscribing = keepSubscribed(room, identity);

  return () => {
    stopResubscribing();
    room.off(RoomEvent.TrackSubscribed, start);
    room.off(RoomEvent.TrackUnsubscribed, stop);
    for (const abort of active.values()) abort.abort();
    active.clear();
  };
}

/**
 * Restores a speaker's audio subscription when it is lost.
 *
 * Measured on LiveKit Cloud with rtc-node 1.2.3, with or without track permissions: when this
 * participant resumes 1 to 3 s after the speaker republished (a full reconnect), the subscription is
 * dropped and never restored, though the publication stays listed. `setSubscribed(true)` alone does
 * nothing, as the SDK still considers it wanted; turning it off and on again resubscribes.
 * Without this the interpreter goes deaf to that speaker for the rest of the call.
 */
export function keepSubscribed(room: Room, identity: string, tickMs = 500): () => void {
  const missing = new Map<string, number>(); // sid -> consecutive ticks unsubscribed
  const tick = () => {
    if (room.connectionState !== ConnectionState.CONN_CONNECTED) return;
    for (const pub of room.remoteParticipants.get(identity)?.trackPublications.values() ?? []) {
      if (pub.kind !== TrackKind.KIND_AUDIO || !pub.sid) continue;
      if (pub.subscribed) {
        missing.delete(pub.sid);
        continue;
      }
      const ticks = (missing.get(pub.sid) ?? 0) + 1;
      missing.set(pub.sid, ticks);
      // Leave a subscription that is merely in progress alone for a tick, then toggle it.
      if (ticks === 2) pub.setSubscribed(false);
      if (ticks === 3) {
        pub.setSubscribed(true);
        missing.delete(pub.sid);
        console.warn(`resubscribed to ${identity}'s audio after losing it`);
      }
    }
  };
  const timer = setInterval(tick, tickMs);
  return () => clearInterval(timer);
}

async function pump(
  track: RemoteTrack,
  signal: AbortSignal,
  onFrames: (frames: AsyncIterable<AudioFrame>, signal: AbortSignal) => Promise<void>,
  filter?: FrameProcessor<AudioFrame>,
): Promise<void> {
  const reader = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1, ...(filter ? { noiseCancellation: filter } : {}) }).getReader();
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
  /** A fresh filter per track, applied before anything hears the audio (for example Krisp on the phone leg). */
  filter?: () => FrameProcessor<AudioFrame>;
  /** Publish now, listen once this resolves: a standby has its track ready but hears nothing yet. */
  ready?: Promise<void>;
  /** Hear only the speaker's track of this name (in person: staff-mic or patient-mic). */
  speakerTrack?: string;
}

/** One direction of interpretation: hears one speaker, publishes one track. */
export async function runLeg({ from, speaker, to, trackName, process = (f) => f, filter, ready, speakerTrack }: Leg): Promise<() => void> {
  const sink = await Sink.publish(to, trackName);
  if (ready) await ready;
  return listen(
    from,
    speaker,
    async (frames, signal) => {
      for await (const frame of process(frames, signal)) await sink.write(frame);
    },
    filter,
    speakerTrack,
  );
}

/** Waits for the in-person tablet to be in the room; `null` if it never comes. */
export function tablet(room: Room, timeoutMs = 30_000): Promise<RemoteParticipant | null> {
  return new Promise((resolve) => {
    const done = (p: RemoteParticipant | null) => {
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantConnected, check);
      resolve(p);
    };
    const check = (p: RemoteParticipant) => {
      if (p.identity === OPERATOR) done(p);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    room.on(RoomEvent.ParticipantConnected, check);
    room.remoteParticipants.forEach(check);
  });
}

/** Waits for the phone leg to be in the room; `null` if it never comes. */
export function phoneLeg(room: Room, timeoutMs = 30_000): Promise<RemoteParticipant | null> {
  return new Promise((resolve) => {
    const done = (p: RemoteParticipant | null) => {
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantConnected, check);
      resolve(p);
    };
    const check = (p: RemoteParticipant) => {
      if (p.kind === ParticipantKind.SIP) done(p);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    room.on(RoomEvent.ParticipantConnected, check);
    room.remoteParticipants.forEach(check);
  });
}
