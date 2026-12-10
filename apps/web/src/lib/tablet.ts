/**
 * An in-person tablet in its session room (docs/in-person.md). One mic, split in Web Audio into two
 * tracks, staff-mic and patient-mic, each behind a gate (TalkGate): only the side whose button is held
 * carries sound, the other carries silence. The interpreter's two lanes each hear one track, so each
 * hears one person, as on a phone call. Both translations play on the tablet's speaker.
 *
 * Like the desk's own browser (callRoom.real.ts), the tablet joins as the operator, denies every
 * subscription before publishing, and lets only interpreters hear its mics.
 */
import { DisconnectReason, LocalAudioTrack, type RemoteParticipant, type RemoteTrack, type RemoteTrackPublication, Room, RoomEvent, Track } from 'livekit-client';
import { useEffect, useReducer, useRef } from 'react';
import { CaptionStore } from './callRoom.real.ts';
import type { CallJoin, RoomConnection } from './callRoom.ts';
import { type Side, TalkGate } from './talkGate.ts';

/** Must match apps/interpreter/src/topics.ts (IN_PERSON, TOPICS.turn). */
export const TABLET_TRACKS = { staff: 'staff-mic', patient: 'patient-mic' } as const satisfies Record<Side, string>;
export const TURN_TOPIC = 'turn';
/** Translations while a side is open: low enough to keep the speaker out of the mic, high enough to know one is playing. */
const DUCKED_VOLUME = 0.15;
/** A side ramps open and shut over this long, so the gate makes no click. */
const RAMP_S = 0.01;

export type MicStatus = 'starting' | 'ok' | 'denied' | 'error';

export interface TabletState {
  connection: RoomConnection;
  interpreterPresent: boolean;
  mic: MicStatus;
  holding: Side | null;
  error: string | null;
  /** Another tab or tablet joined this session: it has it now, so this one must not take it back. */
  replaced: boolean;
}

export interface Tablet extends TabletState {
  captions: CaptionStore['state'];
  /** Returns false when the press was ignored (the other side is held, or nothing is ready). */
  press(side: Side): boolean;
  release(side: Side): void;
}

const isInterpreter = (p: RemoteParticipant) => p.attributes?.role === 'interpreter';

export function useTablet(join: CallJoin | null): Tablet {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const state = useRef<TabletState>({ connection: 'idle', interpreterPresent: false, mic: 'starting', holding: null, error: null, replaced: false });
  const store = useRef<CaptionStore | null>(null);
  const gate = useRef<TalkGate | null>(null);
  /** Resumes audio, which a browser starts suspended until a gesture: the first press is one. */
  const wake = useRef<() => void>(() => {});
  if (join && !store.current) store.current = new CaptionStore(() => 0);

  useEffect(() => {
    if (!join) return;
    let disposed = false;
    const patch = (p: Partial<TabletState>) => {
      if (disposed) return; // an earlier connection's last events say nothing about this one
      state.current = { ...state.current, ...p };
      bump();
    };
    const room = new Room({ adaptiveStream: false, dynacast: false });
    const elements = new Set<HTMLMediaElement>();
    let audio: AudioContext | null = null;
    let mic: MediaStream | null = null;
    const gains = new Map<Side, GainNode>();

    const interpreters = () => [...room.remoteParticipants.values()].filter(isInterpreter);
    const regrant = () => {
      if (disposed) return;
      // Only interpreters hear the tablet's mics: nobody else is in the room, and none may be.
      room.localParticipant.setTrackSubscriptionPermissions(false, interpreters().map((p) => ({ participantIdentity: p.identity, allowAll: true })));
      const present = interpreters().some((p) => p.getTrackPublications().length > 0);
      if (present !== state.current.interpreterPresent) {
        patch({ interpreterPresent: present });
        if (present) syncTurns(); // a replacement that arrives mid-turn
      }
    };

    const sendTurn = (side: Side, phase: 'start' | 'end') => {
      const to = interpreters().map((p) => p.identity);
      if (!to.length || room.state !== 'connected') return;
      void room.localParticipant
        .publishData(new TextEncoder().encode(JSON.stringify({ side, phase })), { reliable: true, topic: TURN_TOPIC, destinationIdentities: to })
        .catch(() => {});
    };
    /** Says again which sides are talking: a start or an end sent while the connection was down was lost. */
    const syncTurns = () => {
      for (const side of ['staff', 'patient'] as const) sendTurn(side, gate.current?.isOpen(side) ? 'start' : 'end');
    };

    gate.current = new TalkGate({
      open(side, on) {
        const g = gains.get(side);
        if (!g || !audio) return;
        g.gain.setTargetAtTime(on ? 1 : 0, audio.currentTime, RAMP_S);
      },
      turnStarted: (side) => sendTurn(side, 'start'),
      turnEnded: (side) => sendTurn(side, 'end'),
      duck(on) {
        for (const el of elements) el.volume = on ? DUCKED_VOLUME : 1;
      },
    });
    const g = gate.current;
    wake.current = () => {
      if (audio?.state === 'suspended') void audio.resume().catch(() => {});
      if (!room.canPlaybackAudio) void room.startAudio().catch(() => {});
    };

    const play = (track: RemoteTrack, _pub: RemoteTrackPublication, who: RemoteParticipant) => {
      if (track.kind === Track.Kind.Audio && isInterpreter(who)) {
        const el = track.attach();
        el.volume = g.holding ? DUCKED_VOLUME : 1;
        document.body.appendChild(el);
        elements.add(el);
      }
      regrant();
    };
    const stopPlaying = (track: RemoteTrack) => {
      for (const el of track.detach()) {
        elements.delete(el);
        el.remove();
      }
      regrant();
    };
    const onData = (payload: Uint8Array, _who?: RemoteParticipant, _kind?: unknown, topic?: string) => {
      if (!topic || !store.current) return;
      try {
        if (store.current.receive(topic, JSON.parse(new TextDecoder().decode(payload)))) bump();
      } catch {
        // A payload that is not JSON: ignored.
      }
    };
    room
      .on(RoomEvent.TrackSubscribed, play)
      .on(RoomEvent.TrackUnsubscribed, stopPlaying)
      .on(RoomEvent.ParticipantConnected, regrant)
      .on(RoomEvent.ParticipantDisconnected, regrant)
      .on(RoomEvent.ParticipantAttributesChanged, regrant)
      .on(RoomEvent.TrackPublished, regrant)
      .on(RoomEvent.DataReceived, onData)
      .on(RoomEvent.Reconnecting, () => patch({ connection: 'reconnecting' }))
      .on(RoomEvent.Reconnected, () => (patch({ connection: 'connected' }), regrant(), syncTurns()))
      .on(RoomEvent.Disconnected, (why) => patch({ connection: 'disconnected', interpreterPresent: false, replaced: why === DisconnectReason.DUPLICATE_IDENTITY }));

    void (async () => {
      patch({ connection: 'connecting', interpreterPresent: false, mic: 'starting', error: null });
      try {
        await room.connect(join.url, join.token, { autoSubscribe: true });
        if (disposed) return void room.disconnect();
        room.localParticipant.setTrackSubscriptionPermissions(false, []); // deny everyone before publishing
        regrant();
        patch({ connection: 'connected', error: null });
      } catch (err) {
        if (!disposed) patch({ connection: 'disconnected', error: err instanceof Error ? err.message : String(err) });
        return;
      }
      try {
        // Echo cancellation stays on: the translations play from the same device, ducked while a side is open.
        mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        if (disposed) return;
        audio = new AudioContext();
        const source = audio.createMediaStreamSource(mic);
        for (const side of ['staff', 'patient'] as const) {
          const gain = audio.createGain();
          gain.gain.value = 0; // silent until its button is held
          const out = audio.createMediaStreamDestination();
          source.connect(gain).connect(out);
          gains.set(side, gain);
          const track = new LocalAudioTrack(out.stream.getAudioTracks()[0]!, undefined, true);
          // No DTX: the interpreter's speech-to-text hears the silence between turns too, and ends
          // its sentences on it. One of the two is the microphone; a room has one per participant.
          await room.localParticipant.publishTrack(track, { name: TABLET_TRACKS[side], source: side === 'staff' ? Track.Source.Microphone : Track.Source.Unknown, dtx: false, red: false });
        }
        patch({ mic: 'ok' });
      } catch (err) {
        if (disposed) return;
        const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        patch({ mic: denied ? 'denied' : 'error', error: denied ? null : err instanceof Error ? err.message : String(err) });
      }
    })();

    return () => {
      disposed = true;
      g.dispose();
      if (gate.current === g) gate.current = null;
      for (const el of elements) el.remove();
      elements.clear();
      mic?.getTracks().forEach((t) => t.stop());
      void audio?.close().catch(() => {});
      void room.disconnect();
    };
  }, [join?.url, join?.token]);

  const ready = () => state.current.connection === 'connected' && state.current.mic === 'ok' && state.current.interpreterPresent;
  return {
    ...state.current,
    holding: gate.current?.holding ?? null,
    captions: store.current?.state ?? new CaptionStore(() => 0).state,
    press(side) {
      if (!ready() || !gate.current) return false;
      wake.current();
      const ok = gate.current.press(side);
      bump();
      return ok;
    },
    release(side) {
      gate.current?.release(side);
      bump();
    },
  };
}
