/**
 * The real call room: joins the LiveKit room as the operator (migrated from apps/web/src/useCallRoom.ts).
 *
 * Three parts, so the rules can be tested without a browser (pages/LiveCall/callRoom.real.test.ts):
 *   - CaptionStore     everything the interpreter sends on data topics (captions, guard, session,
 *                      playback, metrics), kept for the whole session and keyed `${attempt}:${n}`. The
 *                      demo room feeds the same store, so both rooms behave the same.
 *   - connectCallRoom  one LiveKit connection: the mic is locked to nobody before it is published
 *                      (setTrackSubscriptionPermissions(false, [])) and opened only to interpreters,
 *                      re-granted on every participant, track, attribute and reconnect event, because
 *                      the phone leg plays every track it is allowed to hear. A connection abandoned by
 *                      React's double mount ('Client initiated disconnect') is not an error.
 *   - useRealCallRoom  the hook: one store per call (it survives a rejoin with a fresh token), one
 *                      connection per join, acknowledgements in sessionStorage.
 */
import { createAudioAnalyser, type LocalAudioTrack, ParticipantKind, type RemoteParticipant, type RemoteTrack, type RemoteTrackPublication, Room, RoomEvent, Track } from 'livekit-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type AttentionItem, type CallJoin, type CallRoom, type Caption, type GuardCounts, IDLE_CALL_ROOM, type InterimLine, type InterpreterPresence, type MicState, type RoomConnection, type SentenceTiming, type UseCallRoomOptions } from './callRoom.ts';
import { type HeldReason, type ParsedHeld, parseHeld } from './derive.ts';
import { readJson, STORAGE_KEYS, writeJson } from './storage.ts';
import type { CaptionKind, GuardReason, SessionMessage, Speaker } from './types.ts';

// ---- Wire shapes (apps/interpreter/src/topics.ts and cascade.ts). ----
// lib/types.ts types caption ids as numbers; the interpreter sends `${attempt}:${n}` strings. Both are accepted.

export interface WireCaption {
  id: string | number;
  speaker: Speaker;
  kind: CaptionKind;
  text: string;
  language?: string;
  voice?: number;
}
export interface WireGuard {
  captionId: string | number;
  attempt: number;
  direction: Speaker;
  outcome: 'voiced' | 'retried' | 'held' | 'empty';
  kind: 'before' | 'after' | 's2s' | null;
  reasons: GuardReason[];
}
export interface WirePlayback {
  captionId: string | number;
  phase: 'queued' | 'playing' | 'played';
}
export type WireMetric =
  | ({ type: 'stages'; direction: Speaker } & Record<'stt' | 'commit' | 'llm' | 'tts' | 'queue' | 'total', number>)
  | { type: 'guard'; direction?: Speaker; voiced: boolean; retried: boolean };

export const TOPICS = { captions: 'captions', metrics: 'metrics', session: 'session', guard: 'guard', playback: 'playback' } as const;

/** What the store holds; the CallRoom's caption-side fields. */
export interface StoreState {
  captions: Caption[];
  interim: Record<Speaker, InterimLine | null>;
  voices: number;
  guard: Record<Speaker, GuardCounts>;
  timings: SentenceTiming[];
  session: SessionMessage | null;
}

const zero = (): GuardCounts => ({ voiced: 0, retried: 0, held: 0 });
const MAX_TIMINGS = 500;
const speakerOf = (s: unknown): Speaker => (s === 'operator' ? 'operator' : 'caller');

/** A held item from the structured guard report (falls back to the text when it has no reasons). */
export function heldFromGuard(g: Pick<WireGuard, 'outcome' | 'reasons'>, blockedText?: string): ParsedHeld {
  if (g.outcome === 'empty') return { kind: 'service', reasons: [{ kind: 'service', heard: [], translated: [], text: 'no translation came back' }] };
  if (!g.reasons.length) return parseHeld(blockedText ?? 'Not spoken');
  const reasons: HeldReason[] = g.reasons.map((r) => ({ kind: r.kind, heard: r.heard, translated: r.translated, text: `${r.kind}: heard [${r.heard.join(', ')}], translated [${r.translated.join(', ')}]` }));
  const heard = reasons.flatMap((r) => r.heard).join(' ');
  const translated = reasons.flatMap((r) => r.translated).join(' ');
  return { kind: 'dose', reasons, ...(heard ? { heard } : {}), ...(translated ? { translated } : {}) };
}

/**
 * Every caption-side message, for the whole session. Immutable snapshots: each change replaces the
 * arrays it touches, so React sees it.
 */
export class CaptionStore {
  state: StoreState = { captions: [], interim: { caller: null, operator: null }, voices: 1, guard: { caller: zero(), operator: zero() }, timings: [], session: null };
  private index = new Map<string, number>();
  private guards = new Map<string, WireGuard>();
  private played = new Set<string>();
  private playing = new Set<string>();
  /** Old numeric ids: the attempt they were first seen under. */
  private numeric = new Map<number, number>();

  constructor(
    private readonly attemptNow: () => number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** `${attempt}:${n}`, from a string id, or from a number and the attempt at first receipt. */
  private resolve(id: string | number): { key: string; attempt: number; n: number } | null {
    if (typeof id === 'string') {
      const m = /^(\d+):(\d+)$/.exec(id);
      if (m) return { key: id, attempt: Number(m[1]), n: Number(m[2]) };
      const n = Number(id);
      if (!Number.isFinite(n)) return null;
      id = n;
    }
    let attempt = this.numeric.get(id);
    if (attempt === undefined) {
      attempt = this.attemptNow();
      this.numeric.set(id, attempt);
    }
    return { key: `${attempt}:${id}`, attempt, n: id };
  }

  private put(c: Caption) {
    const i = this.index.get(c.key);
    const captions = this.state.captions.slice();
    if (i === undefined) {
      this.index.set(c.key, captions.length);
      captions.push(c);
    } else captions[i] = c;
    this.state = { ...this.state, captions };
  }

  get(key: string): Caption | undefined {
    const i = this.index.get(key);
    return i === undefined ? undefined : this.state.captions[i];
  }

  /** Applies one data message. Returns true when anything changed. Bad payloads are ignored. */
  receive(topic: string, msg: unknown): boolean {
    if (!msg || typeof msg !== 'object') return false;
    switch (topic) {
      case TOPICS.captions:
        return this.caption(msg as WireCaption);
      case TOPICS.guard:
        return this.guardReport(msg as WireGuard);
      case TOPICS.playback:
        return this.playback(msg as WirePlayback);
      case TOPICS.session:
        this.state = { ...this.state, session: msg as SessionMessage };
        return true;
      case TOPICS.metrics:
        return this.metric(msg as WireMetric);
      default:
        return false;
    }
  }

  private caption(c: WireCaption): boolean {
    if (typeof c.text !== 'string') return false;
    const speaker = speakerOf(c.speaker);
    const isInterim = c.kind === 'interim' || (typeof c.id === 'string' && /^\d+:0$/.test(c.id));
    if (isInterim) {
      const text = c.text.trim();
      this.state = { ...this.state, interim: { ...this.state.interim, [speaker]: text ? { text, at: this.now() } : null } };
      return true;
    }
    const r = this.resolve(c.id);
    if (!r) return false;
    const base: Caption = this.get(r.key) ?? { key: r.key, id: r.n, attempt: r.attempt, speaker, source: '', sourceLanguage: null, outcome: 'pending', receivedAt: this.now() };
    const g = this.guards.get(r.key);
    let next: Caption = base;
    if (c.kind === 'source') {
      next = { ...base, source: c.text, sourceLanguage: c.language ?? base.sourceLanguage, ...(c.voice ? { voice: c.voice } : {}) };
      // A final from one speaker clears only that speaker's interim slot.
      this.state = { ...this.state, interim: { ...this.state.interim, [speaker]: null }, voices: Math.max(this.state.voices, c.voice ?? 1) };
    } else if (c.kind === 'translation') {
      const blocked = base.outcome === 'held' || base.outcome === 'no_translation';
      next = { ...base, translation: c.text, translationLanguage: c.language ?? null, outcome: blocked ? base.outcome : this.played.has(r.key) ? 'played' : this.playing.has(r.key) ? 'playing' : 'sent' };
    } else if (c.kind === 'blocked') {
      const held = g && (g.outcome === 'held' || g.outcome === 'empty') ? heldFromGuard(g, c.text) : parseHeld(c.text);
      next = { ...base, blockedText: c.text, held, outcome: held.kind === 'service' ? 'no_translation' : 'held' };
    } else if (c.kind === 'flag') {
      next = { ...base, flag: { text: c.text, kind: g?.kind ?? null, reasons: g?.reasons ?? [] } };
    } else return false;
    this.put(next);
    return true;
  }

  private guardReport(g: WireGuard): boolean {
    const r = this.resolve(g.captionId);
    if (!r || !Array.isArray(g.reasons)) return false;
    this.guards.set(r.key, g);
    const c = this.get(r.key);
    if (!c) return true;
    let next = c;
    if ((c.outcome === 'held' || c.outcome === 'no_translation') && (g.outcome === 'held' || g.outcome === 'empty')) {
      const held = heldFromGuard(g, c.blockedText);
      next = { ...next, held, outcome: held.kind === 'service' ? 'no_translation' : 'held' };
    }
    if (c.flag) next = { ...next, flag: { ...c.flag, kind: g.kind, reasons: g.reasons } };
    if (next !== c) this.put(next);
    return true;
  }

  private playback(p: WirePlayback): boolean {
    if (p.phase !== 'played' && p.phase !== 'playing') return false;
    const r = this.resolve(p.captionId);
    if (!r) return false;
    const c = this.get(r.key);
    if (p.phase === 'playing') {
      if (this.played.has(r.key)) return false;
      this.playing.add(r.key);
      if (c && c.outcome === 'sent') this.put({ ...c, outcome: 'playing' });
      return true;
    }
    this.playing.delete(r.key);
    this.played.add(r.key);
    if (c && (c.outcome === 'sent' || c.outcome === 'playing')) this.put({ ...c, outcome: 'played' });
    return true;
  }

  private metric(m: WireMetric): boolean {
    if (m.type === 'stages') {
      const t: SentenceTiming = { direction: speakerOf(m.direction), stt: m.stt, commit: m.commit, llm: m.llm, tts: m.tts, queue: m.queue, total: m.total, at: this.now() };
      this.state = { ...this.state, timings: [...this.state.timings, t].slice(-MAX_TIMINGS) };
      return true;
    }
    if (m.type === 'guard') {
      const d = speakerOf(m.direction);
      const g = this.state.guard[d];
      const next = m.voiced ? (m.retried ? { ...g, retried: g.retried + 1 } : { ...g, voiced: g.voiced + 1 }) : { ...g, held: g.held + 1 };
      this.state = { ...this.state, guard: { ...this.state.guard, [d]: next } };
      return true;
    }
    return false;
  }
}

// ---- The connection ----

/** The connection-side fields of CallRoom. */
export interface ConnectionState {
  connection: RoomConnection;
  reconnectingSince: number | null;
  joinedAt: number | null;
  error: string | null;
  audioBlocked: boolean;
  interpreter: InterpreterPresence;
  callerPresent: boolean;
  mic: MicState;
}

export const INITIAL_CONNECTION: ConnectionState = {
  connection: 'connecting',
  reconnectingSince: null,
  joinedAt: null,
  error: null,
  audioBlocked: false,
  interpreter: { present: false, attempt: null, standbyPresent: false },
  callerPresent: false,
  mic: { on: false, permission: 'unknown', level: 0, deviceId: '' },
};

export interface ConnectDeps {
  store: CaptionStore;
  /** CallSummary.bridgeAttempt now: which interpreter is the active one. */
  bridgeAttempt: () => number;
  originalVolume: number;
  micDeviceId?: string;
  outputDeviceId?: string;
  /** Push to talk is on now: the mic stays off when this connection comes up (read at connect). */
  startMuted?: () => boolean;
  /** The local call recorder (identity 'recorder') may hear the operator's mic too. */
  recorder?: () => boolean;
  onChange: () => void;
  /** Where remote audio elements go (document.body); null in tests. */
  audioParent?: HTMLElement | null;
  now?: () => number;
}

export interface RoomHandle {
  readonly state: ConnectionState;
  setMic(on: boolean): Promise<void>;
  startAudio(): Promise<void>;
  setOriginalVolume(v: number): void;
  setOutputDevice(id: string): void;
  setMicDevice(id: string): void;
  /** Recompute presence and re-grant (the bridge attempt changed). */
  refresh(): void;
  dispose(): void;
}

const isPermissionError = (err: unknown) => {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  return name === 'NotAllowedError' || name === 'PermissionDeniedError' || /permission|not allowed|denied/i.test(msg);
};

/**
 * One connection to the call room. The returned handle's state changes in place; `onChange` fires
 * after every change. Everything after dispose() is ignored.
 */
/**
 * How loud the caller's own voice plays for the operator: the chosen level (which may be off) while an
 * interpreter is translating, and full volume whenever nothing is (no interpreter in the room, or an
 * English call passed straight through). Models refusing for credits is handled by the caller of this,
 * which passes 1 as the setting (callSession.tsx).
 */
export function callerVolumeFor(interpreterPresent: boolean, mode: 'translating' | 'passthrough' | 'tone' | null, setting: number): number {
  return interpreterPresent && mode !== 'passthrough' ? setting : 1;
}

export function connectCallRoom(room: Room, join: CallJoin, deps: ConnectDeps): RoomHandle {
  const now = deps.now ?? (() => Date.now());
  let state: ConnectionState = { ...INITIAL_CONNECTION, mic: { ...INITIAL_CONNECTION.mic, deviceId: deps.micDeviceId ?? '' } };
  let disposed = false;
  let originalVolume = deps.originalVolume;
  let micDeviceId = deps.micDeviceId ?? '';
  const elements = new Map<string, { el: HTMLMediaElement; caller: boolean }>();
  let meter: { track: LocalAudioTrack; stop: () => void } | null = null;

  /**
   * The caller's own voice: at the operator's chosen level (it may be off) while an interpreter is
   * translating, and at full volume whenever there is no translation to listen to (no interpreter in
   * the room, or an English call passed straight through). Then it is all the operator has.
   */
  const callerVolume = () => callerVolumeFor(state.interpreter.present, deps.store.state.session?.mode ?? null, originalVolume);
  const applyVolumes = () => {
    for (const { el, caller } of elements.values()) if (caller) el.volume = callerVolume();
  };

  const patch = (p: Partial<ConnectionState>) => {
    if (disposed) return;
    state = { ...state, ...p };
    applyVolumes();
    deps.onChange();
  };
  const patchMic = (p: Partial<MicState>) => patch({ mic: { ...state.mic, ...p } });

  const remotes = () => [...room.remoteParticipants.values()];
  const interpreters = () => remotes().filter((p) => p.isAgent && p.attributes?.role === 'interpreter');
  const attemptOf = (p: RemoteParticipant) => {
    const n = Number(p.attributes?.attempt);
    return Number.isFinite(n) ? n : null;
  };

  const regrant = () => {
    if (disposed) return;
    const all = interpreters();
    // Only interpreters may hear the operator; everyone else (the phone leg included) is denied.
    // The one exception, when switched on for local testing: the hidden call recorder.
    const recorder = deps.recorder?.() ? [{ participantIdentity: 'recorder', allowAll: true }] : [];
    room.localParticipant.setTrackSubscriptionPermissions(false, [
      ...all.map((p) => ({ participantIdentity: p.identity, allowAll: true })),
      ...recorder,
    ]);
    const current = deps.bridgeAttempt();
    const withTracks = all.filter((p) => p.getTrackPublications().length > 0);
    const active = withTracks.filter((p) => {
      const a = attemptOf(p);
      return a === null || current <= 0 || a <= current;
    });
    const attempts = active.map(attemptOf).filter((a): a is number => a !== null);
    const interpreter: InterpreterPresence = {
      present: active.length > 0,
      attempt: attempts.length ? Math.max(...attempts) : null,
      standbyPresent: current > 0 && all.some((p) => (attemptOf(p) ?? 0) > current),
    };
    const callerPresent = remotes().some((p) => p.kind === ParticipantKind.SIP);
    const same = state.interpreter.present === interpreter.present && state.interpreter.attempt === interpreter.attempt && state.interpreter.standbyPresent === interpreter.standbyPresent && state.callerPresent === callerPresent;
    if (!same) patch({ interpreter, callerPresent });
  };

  const play = (track: RemoteTrack, pub: RemoteTrackPublication, who: RemoteParticipant) => {
    if (track.kind === Track.Kind.Audio && deps.audioParent !== null) {
      const el = track.attach();
      const caller = who.kind === ParticipantKind.SIP;
      // The caller's own voice under the interpretation (optional), or at full volume with none: callerVolume().
      el.volume = caller ? callerVolume() : 1;
      (deps.audioParent ?? document.body).appendChild(el);
      elements.set(pub.trackSid, { el, caller });
    }
    regrant();
  };
  const stopPlaying = (track: RemoteTrack, pub: RemoteTrackPublication) => {
    track.detach().forEach((el) => el.remove());
    elements.delete(pub.trackSid);
    regrant();
  };

  const decoder = new TextDecoder();
  const onData = (payload: Uint8Array, _who: unknown, _kind: unknown, topic?: string) => {
    if (disposed || !topic) return;
    let msg: unknown;
    try {
      msg = JSON.parse(decoder.decode(payload));
    } catch {
      return;
    }
    if (deps.store.receive(topic, msg)) {
      applyVolumes(); // the session topic says whether this call is translated or passed through
      deps.onChange();
    }
  };

  const startMeter = (track: LocalAudioTrack | undefined) => {
    if (!track || meter?.track === track || typeof window === 'undefined' || typeof AudioContext === 'undefined') return;
    meter?.stop();
    try {
      const a = createAudioAnalyser(track, { cloneTrack: true });
      const timer = setInterval(() => {
        const level = state.mic.on ? Math.round(Math.min(1, a.calculateVolume() * 4) * 20) / 20 : 0;
        if (level !== state.mic.level) patchMic({ level });
      }, 125);
      meter = {
        track,
        stop: () => {
          clearInterval(timer);
          void a.cleanup().catch(() => {});
        },
      };
    } catch {
      meter = null;
    }
  };

  // ---- Device unplugged mid-call: fall back to the browser default and say so (mic.fellBack) ----
  /** The input actually asked for: the chosen one, or the default once it is gone. */
  const wantedInput = () => (state.mic.fellBack ? '' : micDeviceId);
  let unwatchTrack: (() => void) | null = null;
  const watchTrack = (track: LocalAudioTrack | undefined) => {
    unwatchTrack?.();
    unwatchTrack = null;
    const mst = track?.mediaStreamTrack;
    if (!mst || typeof mst.addEventListener !== 'function') return;
    const onEnded = () => void fallBack();
    mst.addEventListener('ended', onEnded);
    unwatchTrack = () => mst.removeEventListener('ended', onEnded);
  };
  const micTrack = () => room.localParticipant.getTrackPublication?.(Track.Source.Microphone)?.audioTrack as LocalAudioTrack | undefined;
  /** Restart the published mic on `deviceId` ('' for the default) and follow the new track. */
  const switchInput = async (deviceId: string) => {
    if (disposed || state.connection !== 'connected') return;
    try {
      await room.switchActiveDevice('audioinput', deviceId || 'default');
    } catch {
      // The next enableMic asks for the same input.
    }
    if (disposed) return;
    const track = micTrack();
    watchTrack(track);
    if (track && state.mic.on) {
      meter?.stop();
      meter = null;
      startMeter(track);
    }
  };
  const fallBack = async () => {
    if (disposed) return;
    patchMic({ fellBack: true });
    await switchInput('');
  };
  const onDeviceChange = () => {
    if (disposed || !micDeviceId) return;
    void navigator.mediaDevices
      .enumerateDevices()
      .then((list) => {
        if (disposed) return;
        const present = list.some((d) => d.kind === 'audioinput' && d.deviceId === micDeviceId);
        if (!present && !state.mic.fellBack) void fallBack();
        else if (present && state.mic.fellBack) {
          // The chosen input is back: use it again.
          patchMic({ fellBack: false });
          void switchInput(micDeviceId);
        }
      })
      .catch(() => {});
  };
  const devices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (devices && typeof devices.addEventListener === 'function') devices.addEventListener('devicechange', onDeviceChange);

  const enableMic = async (on: boolean) => {
    try {
      const input = wantedInput();
      const pub = await room.localParticipant.setMicrophoneEnabled(on, on && input ? { deviceId: input } : undefined);
      if (disposed) return;
      patchMic({ on, permission: on ? 'granted' : state.mic.permission, level: on ? state.mic.level : 0 });
      if (on) {
        const track = pub?.audioTrack as LocalAudioTrack | undefined;
        startMeter(track);
        watchTrack(track);
      }
    } catch (err) {
      if (disposed) return;
      if (isPermissionError(err)) patchMic({ on: false, permission: 'denied', level: 0 });
      else patch({ mic: { ...state.mic, on: false, level: 0 }, error: `Microphone: ${err instanceof Error ? err.message : String(err)}` });
    }
  };

  room
    .on(RoomEvent.TrackSubscribed, play)
    .on(RoomEvent.TrackUnsubscribed, stopPlaying)
    .on(RoomEvent.ParticipantConnected, regrant)
    .on(RoomEvent.ParticipantDisconnected, regrant)
    .on(RoomEvent.TrackPublished, regrant)
    .on(RoomEvent.TrackUnpublished, regrant)
    .on(RoomEvent.ParticipantAttributesChanged, regrant)
    .on(RoomEvent.Reconnecting, () => patch({ connection: 'reconnecting', reconnectingSince: state.reconnectingSince ?? now() }))
    .on(RoomEvent.SignalReconnecting, () => patch({ connection: 'reconnecting', reconnectingSince: state.reconnectingSince ?? now() }))
    .on(RoomEvent.Reconnected, () => {
      patch({ connection: 'connected', reconnectingSince: null });
      regrant();
    })
    .on(RoomEvent.Disconnected, () => patch({ connection: 'disconnected', reconnectingSince: null, mic: { ...state.mic, on: false, level: 0 } }))
    .on(RoomEvent.AudioPlaybackStatusChanged, () => patch({ audioBlocked: !room.canPlaybackAudio }))
    .on(RoomEvent.MediaDevicesError, (err: unknown) => {
      if (isPermissionError(err)) patchMic({ on: false, permission: 'denied', level: 0 });
    })
    .on(RoomEvent.DataReceived, onData);

  // Follow the browser's own microphone permission when it can tell us.
  let permissionStatus: PermissionStatus | null = null;
  const onPermission = () => {
    if (!permissionStatus) return;
    const s = permissionStatus.state;
    patchMic({ permission: s === 'granted' ? 'granted' : s === 'denied' ? 'denied' : state.mic.permission });
  };
  try {
    void navigator.permissions
      ?.query({ name: 'microphone' as PermissionName })
      .then((s) => {
        if (disposed) return;
        permissionStatus = s;
        s.addEventListener('change', onPermission);
        if (s.state === 'denied') onPermission();
      })
      .catch(() => {});
  } catch {
    // No Permissions API: the publish result tells us instead.
  }

  void (async () => {
    try {
      await room.connect(join.url, join.token, { autoSubscribe: true });
      if (disposed) return void room.disconnect();
      // Deny everyone first, before anything is published.
      room.localParticipant.setTrackSubscriptionPermissions(false, []);
      regrant();
      patch({ connection: 'connected', joinedAt: state.joinedAt ?? now(), error: null, audioBlocked: !room.canPlaybackAudio });
      if (deps.outputDeviceId) void room.switchActiveDevice('audiooutput', deps.outputDeviceId).catch(() => {});
      // Push to talk: the mic opens only while F2 is held, on this connection as on the first.
      await enableMic(!(deps.startMuted?.() ?? false));
    } catch (err) {
      // A connection this effect abandoned (React mounts twice in development) fails with
      // "Client initiated disconnect". That is not an error for the room that replaced it.
      if (disposed) return;
      patch({ connection: 'disconnected', error: err instanceof Error ? err.message : String(err) });
    }
  })();

  return {
    get state() {
      return state;
    },
    setMic: (on) => enableMic(on),
    startAudio: async () => {
      try {
        await room.startAudio();
      } finally {
        patch({ audioBlocked: !room.canPlaybackAudio });
      }
    },
    setOriginalVolume: (v) => {
      originalVolume = v;
      applyVolumes();
    },
    setOutputDevice: (id) => {
      void room.switchActiveDevice('audiooutput', id || 'default').catch(() => {});
    },
    setMicDevice: (id) => {
      micDeviceId = id;
      patchMic({ deviceId: id, fellBack: false });
      void switchInput(id);
    },
    refresh: regrant,
    dispose: () => {
      disposed = true;
      meter?.stop();
      meter = null;
      unwatchTrack?.();
      unwatchTrack = null;
      if (devices && typeof devices.removeEventListener === 'function') devices.removeEventListener('devicechange', onDeviceChange);
      permissionStatus?.removeEventListener('change', onPermission);
      elements.forEach(({ el }) => el.remove());
      elements.clear();
      room.removeAllListeners();
      void room.disconnect();
    },
  };
}

// ---- Acknowledgements and attention ----

export type Acks = Record<string, { how: 'read_back' | 'asked_repeat'; at: number }>;

/** Held and no-translation items, newest first, from the captions and the local acknowledgements. */
export function attentionOf(captions: Caption[], acks: Acks): AttentionItem[] {
  const out: AttentionItem[] = [];
  for (const c of captions) {
    if (!c.held || (c.outcome !== 'held' && c.outcome !== 'no_translation')) continue;
    out.push({ key: c.key, captionKey: c.key, kind: c.outcome === 'no_translation' ? 'no_translation' : 'held', speaker: c.speaker, held: c.held, at: c.receivedAt, ack: acks[c.key] ?? null });
  }
  return out.reverse();
}

/** Local acknowledgements for a call (sessionStorage 'desk.ack.v0.<callId>'): shared by both rooms. */
export function useAcks(callId: string | null): [Acks, (key: string, how: 'read_back' | 'asked_repeat') => void] {
  const [acks, setAcks] = useState<Acks>({});
  useEffect(() => {
    setAcks(callId ? readJson<Acks>(STORAGE_KEYS.ack(callId), {}, 'session') : {});
  }, [callId]);
  const acknowledge = useCallback(
    (key: string, how: 'read_back' | 'asked_repeat') =>
      setAcks((prev) => {
        if (prev[key]) return prev;
        const next = { ...prev, [key]: { how, at: Date.now() } };
        if (callId) writeJson(STORAGE_KEYS.ack(callId), next, 'session');
        return next;
      }),
    [callId],
  );
  return [acks, acknowledge];
}

/** Builds the CallRoom both implementations return. */
export function composeRoom(parts: {
  callId: string;
  conn: ConnectionState;
  store: StoreState;
  acks: Acks;
  acknowledge: CallRoom['acknowledge'];
  setMic: CallRoom['setMic'];
  startAudio: CallRoom['startAudio'];
  reconnect: CallRoom['reconnect'];
}): CallRoom {
  const attention = attentionOf(parts.store.captions, parts.acks);
  return {
    callId: parts.callId,
    ...parts.conn,
    session: parts.store.session,
    captions: parts.store.captions,
    interim: parts.store.interim,
    voices: parts.store.voices,
    guard: parts.store.guard,
    timings: parts.store.timings,
    attention,
    unreadHeld: attention.filter((a) => !a.ack).length,
    acknowledge: parts.acknowledge,
    setMic: parts.setMic,
    startAudio: parts.startAudio,
    reconnect: parts.reconnect,
  };
}

// ---- The hook ----

export function useRealCallRoom(join: CallJoin | null, options: UseCallRoomOptions): CallRoom {
  const callId = join?.callId ?? null;
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick((t) => t + 1), []);
  const [nonce, setNonce] = useState(0);
  const attempt = useRef(options.bridgeAttempt);
  attempt.current = options.bridgeAttempt;
  const volume = useRef(options.originalVolume);
  volume.current = options.originalVolume;
  const devices = useRef({ mic: options.micDeviceId ?? '', out: options.outputDeviceId ?? '' });
  devices.current = { mic: options.micDeviceId ?? '', out: options.outputDeviceId ?? '' };
  const startMuted = useRef(options.startMuted ?? false);
  startMuted.current = options.startMuted ?? false;
  const recorder = useRef(options.recorder ?? false);
  recorder.current = options.recorder ?? false;

  // One store per call: a rejoin with a fresh token keeps the session's captions.
  const store = useRef<{ callId: string; store: CaptionStore } | null>(null);
  if (callId && store.current?.callId !== callId) store.current = { callId, store: new CaptionStore(() => attempt.current) };
  const handle = useRef<RoomHandle | null>(null);
  const [acks, acknowledge] = useAcks(callId);

  useEffect(() => {
    if (!join || !store.current) return;
    const room = new Room({ adaptiveStream: false, dynacast: false });
    const h = connectCallRoom(room, join, {
      store: store.current.store,
      bridgeAttempt: () => attempt.current,
      originalVolume: volume.current,
      micDeviceId: devices.current.mic,
      outputDeviceId: devices.current.out,
      startMuted: () => startMuted.current,
      recorder: () => recorder.current,
      onChange: bump,
    });
    handle.current = h;
    bump();
    return () => {
      h.dispose();
      if (handle.current === h) handle.current = null;
    };
  }, [join?.url, join?.token, join?.callId, nonce, bump]);

  useEffect(() => handle.current?.refresh(), [options.bridgeAttempt]);
  useEffect(() => handle.current?.setOriginalVolume(options.originalVolume), [options.originalVolume]);
  useEffect(() => {
    if (options.outputDeviceId !== undefined) handle.current?.setOutputDevice(options.outputDeviceId);
  }, [options.outputDeviceId]);
  useEffect(() => {
    if (options.micDeviceId !== undefined && handle.current && handle.current.state.mic.deviceId !== options.micDeviceId) handle.current.setMicDevice(options.micDeviceId);
  }, [options.micDeviceId]);

  const setMic = useCallback(async (on: boolean) => {
    await handle.current?.setMic(on);
  }, []);
  const startAudio = useCallback(async () => {
    await handle.current?.startAudio();
  }, []);
  const reconnect = useCallback(() => setNonce((n) => n + 1), []);

  return useMemo(() => {
    if (!join || !store.current) return IDLE_CALL_ROOM;
    return composeRoom({
      callId: join.callId,
      conn: handle.current?.state ?? INITIAL_CONNECTION,
      store: store.current.store.state,
      acks,
      acknowledge,
      setMic,
      startAudio,
      reconnect,
    });
    // tick: the handle and store change in place and bump it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, join, acks, acknowledge, setMic, startAudio, reconnect]);
}
