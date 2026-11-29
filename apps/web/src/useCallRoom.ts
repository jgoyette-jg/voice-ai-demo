import {
  type Participant,
  ParticipantKind,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  Room,
  RoomEvent,
  Track,
} from 'livekit-client';
import { useEffect, useRef, useState } from 'react';

/** The caller's own voice plays under the interpretation, so tone and emotion still come through. */
export const ORIGINAL_VOLUME = 0.3;

/** A line on the operator's screen: one spoken sentence and, once ready, its translation. */
/** One interpreted sentence: milliseconds per stage, each from the end of the speaker's speech. */
export interface SentenceTiming {
  direction: 'caller' | 'operator';
  stt: number;
  commit: number;
  llm: number;
  tts: number;
  queue: number;
  total: number;
  at: number;
}
export interface GuardCounts {
  voiced: number;
  retried: number;
  held: number;
}

export interface CaptionLine {
  id: number;
  speaker: 'caller' | 'operator';
  source: string;
  translation?: string;
  /** Not spoken: the guard found a number, dose or medication changed in translation. */
  blocked?: string;
  /** Spoken, but worth checking (for example a negation). */
  flag?: string;
  /** Which voice on the caller's line, by first appearance. A hint, not an identity. */
  voice?: number;
}

export interface RoomStatus {
  connection: 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  interpreterPresent: boolean;
  callerPresent: boolean;
  micOn: boolean;
  needsClick: boolean;
  error?: string;
}

/**
 * Joins the call room as the operator. The mic is locked to nobody before it is published and opened
 * only to the interpreter, re-granted to each replacement, because the phone leg plays every track it
 * is allowed to hear.
 */
export function useCallRoom(join: { url: string; token: string } | null) {
  const room = useRef<Room | null>(null);
  const [captions, setCaptions] = useState<CaptionLine[]>([]);
  /** The most voices heard on the caller's line so far. */
  const [voices, setVoices] = useState(1);
  const [timings, setTimings] = useState<SentenceTiming[]>([]);
  const [guard, setGuard] = useState<GuardCounts>({ voiced: 0, retried: 0, held: 0 });
  const [interim, setInterim] = useState<{ speaker: string; text: string } | null>(null);
  const [status, setStatus] = useState<RoomStatus>({
    connection: 'connecting',
    interpreterPresent: false,
    callerPresent: false,
    micOn: false,
    needsClick: false,
  });

  useEffect(() => {
    if (!join) return;
    const r = new Room({ adaptiveStream: false, dynacast: false });
    room.current = r;
    const elements = new Map<string, HTMLMediaElement>();
    const patch = (p: Partial<RoomStatus>) => setStatus((s) => ({ ...s, ...p }));

    const interpreters = () => [...r.remoteParticipants.values()].filter((p) => p.isAgent && p.attributes.role === 'interpreter');
    const regrant = () => {
      // Only interpreters may hear the operator; everyone else is denied.
      r.localParticipant.setTrackSubscriptionPermissions(
        false,
        interpreters().map((p) => ({ participantIdentity: p.identity, allowAll: true })),
      );
      patch({
        interpreterPresent: interpreters().some((p) => p.getTrackPublications().length > 0),
        callerPresent: [...r.remoteParticipants.values()].some((p) => p.kind === ParticipantKind.SIP),
      });
    };

    const play = (track: RemoteTrack, pub: RemoteTrackPublication, who: RemoteParticipant) => {
      if (track.kind !== Track.Kind.Audio) return;
      const el = track.attach();
      el.volume = who.kind === ParticipantKind.SIP ? ORIGINAL_VOLUME : 1;
      document.body.appendChild(el);
      elements.set(pub.trackSid, el);
      regrant();
    };
    const stopPlaying = (track: RemoteTrack, pub: RemoteTrackPublication) => {
      track.detach().forEach((el) => el.remove());
      elements.delete(pub.trackSid);
      regrant();
    };

    r.on(RoomEvent.TrackSubscribed, play)
      .on(RoomEvent.TrackUnsubscribed, stopPlaying)
      .on(RoomEvent.ParticipantConnected, regrant)
      .on(RoomEvent.ParticipantDisconnected, regrant)
      .on(RoomEvent.TrackPublished, regrant)
      .on(RoomEvent.ParticipantAttributesChanged, regrant)
      .on(RoomEvent.Reconnecting, () => patch({ connection: 'reconnecting' }))
      .on(RoomEvent.Reconnected, () => {
        patch({ connection: 'connected' });
        regrant();
      })
      .on(RoomEvent.Disconnected, () => patch({ connection: 'disconnected', micOn: false }))
      .on(RoomEvent.AudioPlaybackStatusChanged, () => patch({ needsClick: !r.canPlaybackAudio }))
      .on(RoomEvent.DataReceived, (payload, _who, _kind, topic) => {
        if (topic === 'metrics') {
          const m = JSON.parse(new TextDecoder().decode(payload)) as { type: string; voiced?: boolean; retried?: boolean } & Omit<SentenceTiming, 'at'>;
          if (m.type === 'stages') setTimings((prev) => [...prev, { ...m, at: Date.now() }].slice(-30));
          if (m.type === 'guard')
            setGuard((g) => (m.voiced ? (m.retried ? { ...g, retried: g.retried + 1 } : { ...g, voiced: g.voiced + 1 }) : { ...g, held: g.held + 1 }));
          return;
        }
        if (topic !== 'captions') return;
        const c = JSON.parse(new TextDecoder().decode(payload)) as { id: number; speaker: 'caller' | 'operator'; kind: string; text: string; voice?: number };
        if (c.kind === 'interim') return setInterim({ speaker: c.speaker, text: c.text });
        setInterim(null);
        setCaptions((prev) => {
          const existing = prev.find((l) => l.id === c.id);
          const next = existing
            ? prev.map((l) => (l.id === c.id ? { ...l, ...(c.kind === 'source' ? { source: c.text, ...(c.voice ? { voice: c.voice } : {}) } : { [c.kind]: c.text }) } : l))
            : [
                ...prev,
                { id: c.id, speaker: c.speaker, source: c.kind === 'source' ? c.text : '', ...(c.voice ? { voice: c.voice } : {}), ...(c.kind !== 'source' ? { [c.kind]: c.text } : {}) },
              ];
          if (c.voice && c.voice > 1) setVoices((v) => Math.max(v, c.voice!));
          return next.slice(-12);
        });
      });

    let cancelled = false;
    void (async () => {
      try {
        await r.connect(join.url, join.token, { autoSubscribe: true });
        if (cancelled) return void r.disconnect();
        r.localParticipant.setTrackSubscriptionPermissions(false, []); // deny everyone first
        regrant();
        await r.localParticipant.setMicrophoneEnabled(true);
        patch({ connection: 'connected', micOn: true, needsClick: !r.canPlaybackAudio, error: undefined });
      } catch (err) {
        // A connection this effect abandoned (React mounts twice in development) fails with
        // "Client initiated disconnect". That is not an error for the room that replaced it.
        if (cancelled) return;
        patch({ connection: 'disconnected', error: err instanceof Error ? err.message : String(err) });
      }
    })();

    return () => {
      cancelled = true;
      elements.forEach((el) => el.remove());
      void r.disconnect();
      room.current = null;
    };
  }, [join?.url, join?.token]);

  return {
    status,
    captions,
    voices,
    timings,
    guard,
    interim,
    setMic: async (on: boolean) => {
      await room.current?.localParticipant.setMicrophoneEnabled(on);
      setStatus((s) => ({ ...s, micOn: on }));
    },
    startAudio: async () => {
      await room.current?.startAudio();
      setStatus((s) => ({ ...s, needsClick: false }));
    },
  };
}

export type { Participant };
