/**
 * The real call room's rules, with a fake LiveKit Room: the mic is denied to everyone before it is
 * published and granted only to interpreters, re-granted on every participant/track/attribute/
 * reconnect event; an abandoned double-mount connection is not an error; captions are kept for the
 * whole session keyed `${attempt}:${n}`, with per-direction guard counts and both interim slots.
 */
import type { Room } from 'livekit-client';
import { describe, expect, it } from 'vitest';
import { attentionOf, CaptionStore, callerVolumeFor, connectCallRoom, TOPICS } from '../../lib/callRoom.real.ts';

type Perm = { participantIdentity: string; allowAll: boolean };
type Call = ['perm', boolean, Perm[]] | ['mic', boolean];

interface FakeParticipant {
  identity: string;
  isAgent: boolean;
  kind: number;
  attributes: Record<string, string>;
  getTrackPublications: () => unknown[];
}

const SIP = 3;
const AGENT = 4;
const STANDARD = 0;

const interpreter = (identity: string, attempt: number, tracks = 1): FakeParticipant => ({
  identity,
  isAgent: true,
  kind: AGENT,
  attributes: { role: 'interpreter', attempt: String(attempt) },
  getTrackPublications: () => Array.from({ length: tracks }, () => ({})),
});
const phone = (): FakeParticipant => ({ identity: 'sip-caller', isAgent: false, kind: SIP, attributes: {}, getTrackPublications: () => [{}] });

class FakeRoom {
  calls: Call[] = [];
  handlers = new Map<string, Array<(...a: unknown[]) => void>>();
  remoteParticipants = new Map<string, FakeParticipant>();
  canPlaybackAudio = true;
  disconnected = 0;
  connectImpl: () => Promise<void> = async () => {};
  micImpl: (on: boolean) => Promise<undefined> = async () => undefined;
  localParticipant = {
    setTrackSubscriptionPermissions: (all: boolean, perms: Perm[] = []) => {
      this.calls.push(['perm', all, perms]);
    },
    setMicrophoneEnabled: async (on: boolean) => {
      this.calls.push(['mic', on]);
      return this.micImpl(on);
    },
  };
  on(event: string, fn: (...a: unknown[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }
  removeAllListeners() {
    this.handlers.clear();
    return this;
  }
  connect() {
    return this.connectImpl();
  }
  async disconnect() {
    this.disconnected++;
  }
  async startAudio() {}
  async switchActiveDevice() {
    return true;
  }
  add(p: FakeParticipant) {
    this.remoteParticipants.set(p.identity, p);
  }
  lastPerms(): Perm[] | null {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const c = this.calls[i]!;
      if (c[0] === 'perm') return c[2];
    }
    return null;
  }
  permCount() {
    return this.calls.filter((c) => c[0] === 'perm').length;
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const JOIN = { callId: 'c1', url: 'wss://example.test', token: 't' };

function start(room: FakeRoom, attempt = 1) {
  let changes = 0;
  const store = new CaptionStore(() => attempt);
  const h = connectCallRoom(room as unknown as Room, JOIN, { store, bridgeAttempt: () => attempt, originalVolume: 0.3, onChange: () => changes++, audioParent: null });
  return { h, store, changes: () => changes };
}

describe("the caller's own voice for the operator", () => {
  it('plays at the chosen level, which may be off, only while an interpreter is translating', () => {
    expect(callerVolumeFor(true, 'translating', 0)).toBe(0);
    expect(callerVolumeFor(true, 'translating', 0.3)).toBe(0.3);
    expect(callerVolumeFor(true, null, 0)).toBe(0); // before the interpreter reports its mode
  });
  it('plays at full volume when nothing is being translated, whatever the setting', () => {
    expect(callerVolumeFor(false, 'translating', 0)).toBe(1); // interpreter lost
    expect(callerVolumeFor(false, null, 0)).toBe(1); // not joined yet
    expect(callerVolumeFor(true, 'passthrough', 0)).toBe(1); // an English call, no interpretation
  });
});

describe('connectCallRoom: who may hear the operator', () => {
  it('denies everyone before the mic is published, then grants only interpreters', async () => {
    const room = new FakeRoom();
    room.add(interpreter('interp-1', 1));
    room.add(phone());
    const { h } = start(room);
    await flush();
    const firstPerm = room.calls.findIndex((c) => c[0] === 'perm');
    const firstMic = room.calls.findIndex((c) => c[0] === 'mic' && c[1] === true);
    expect(firstPerm).toBeGreaterThanOrEqual(0);
    expect(room.calls[firstPerm]).toEqual(['perm', false, []]);
    expect(firstMic).toBeGreaterThan(firstPerm);
    // Every grant is allParticipantsAllowed=false and names interpreters only.
    for (const c of room.calls) if (c[0] === 'perm') expect(c[1]).toBe(false);
    expect(room.lastPerms()).toEqual([{ participantIdentity: 'interp-1', allowAll: true }]);
    expect(h.state.connection).toBe('connected');
    expect(h.state.interpreter).toEqual({ present: true, attempt: 1, standbyPresent: false });
    expect(h.state.callerPresent).toBe(true);
    expect(h.state.mic.on).toBe(true);
    expect(h.state.joinedAt).not.toBeNull();
  });

  it('re-grants on every participant, track, attribute and reconnect event', async () => {
    const room = new FakeRoom();
    room.add(interpreter('interp-1', 1));
    const { h } = start(room);
    await flush();

    room.add(interpreter('interp-2', 2));
    let n = room.permCount();
    room.emit('participantConnected');
    expect(room.permCount()).toBe(n + 1);
    expect(room.lastPerms()?.map((p) => p.participantIdentity).sort()).toEqual(['interp-1', 'interp-2']);
    // A standby (attempt above the bridge attempt) is granted too, and reported as standing by.
    expect(h.state.interpreter.standbyPresent).toBe(true);

    // A participant that becomes an interpreter by attribute is granted on that event.
    const other: FakeParticipant = { identity: 'late', isAgent: true, kind: AGENT, attributes: {}, getTrackPublications: () => [] };
    room.add(other);
    room.emit('participantConnected');
    expect(room.lastPerms()?.some((p) => p.participantIdentity === 'late')).toBe(false);
    other.attributes = { role: 'interpreter', attempt: '1' };
    n = room.permCount();
    room.emit('participantAttributesChanged');
    expect(room.permCount()).toBe(n + 1);
    expect(room.lastPerms()?.some((p) => p.participantIdentity === 'late')).toBe(true);

    for (const event of ['trackPublished', 'trackUnpublished', 'participantDisconnected']) {
      n = room.permCount();
      room.emit(event);
      expect(room.permCount()).toBe(n + 1);
    }

    room.emit('reconnecting');
    expect(h.state.connection).toBe('reconnecting');
    expect(h.state.reconnectingSince).not.toBeNull();
    n = room.permCount();
    room.emit('reconnected');
    expect(room.permCount()).toBe(n + 1);
    expect(h.state.connection).toBe('connected');
    expect(h.state.reconnectingSince).toBeNull();

    // A non-interpreter agent and a standard participant are never granted.
    room.add({ identity: 'intake-ai', isAgent: true, kind: AGENT, attributes: { role: 'intake' }, getTrackPublications: () => [{}] });
    room.add({ identity: 'someone', isAgent: false, kind: STANDARD, attributes: { role: 'interpreter' }, getTrackPublications: () => [{}] });
    room.emit('participantConnected');
    const ids = room.lastPerms()?.map((p) => p.participantIdentity) ?? [];
    expect(ids).not.toContain('intake-ai');
    expect(ids).not.toContain('someone');
    expect(ids).not.toContain('sip-caller');
  });

  it('treats the interpreter as lost when it leaves', async () => {
    const room = new FakeRoom();
    room.add(interpreter('interp-1', 1));
    const { h } = start(room);
    await flush();
    room.remoteParticipants.delete('interp-1');
    room.emit('participantDisconnected');
    expect(h.state.interpreter.present).toBe(false);
  });

  it('does not report the abandoned connection of a double mount as an error', async () => {
    const room = new FakeRoom();
    room.connectImpl = () => new Promise((_, reject) => setTimeout(() => reject(new Error('Client initiated disconnect')), 0));
    const { h, changes } = start(room);
    const before = changes();
    h.dispose();
    await flush();
    expect(h.state.error).toBeNull();
    expect(changes()).toBe(before);
    expect(room.calls.some((c) => c[0] === 'mic')).toBe(false);
    expect(room.disconnected).toBeGreaterThan(0);
  });

  it('reports a real connect failure', async () => {
    const room = new FakeRoom();
    room.connectImpl = async () => {
      throw new Error('could not establish signal connection');
    };
    const { h } = start(room);
    await flush();
    expect(h.state.connection).toBe('disconnected');
    expect(h.state.error).toMatch(/signal connection/);
  });

  it('a connect that resolves after dispose disconnects and publishes nothing', async () => {
    const room = new FakeRoom();
    let resolve!: () => void;
    room.connectImpl = () => new Promise<void>((r) => (resolve = r));
    const { h } = start(room);
    h.dispose();
    resolve();
    await flush();
    expect(room.calls.some((c) => c[0] === 'mic')).toBe(false);
    expect(room.disconnected).toBeGreaterThanOrEqual(2);
  });

  it('keeps the room connected when the mic permission is denied', async () => {
    const room = new FakeRoom();
    room.micImpl = async () => {
      const e = new Error('Permission denied');
      e.name = 'NotAllowedError';
      throw e;
    };
    const { h } = start(room);
    await flush();
    expect(h.state.connection).toBe('connected');
    expect(h.state.mic).toMatchObject({ on: false, permission: 'denied' });
  });

  it('ignores its own disconnect after dispose', async () => {
    const room = new FakeRoom();
    const { h, changes } = start(room);
    await flush();
    h.dispose();
    const before = changes();
    room.emit('disconnected');
    expect(changes()).toBe(before);
  });
});

describe('CaptionStore', () => {
  const at = () => 1000;

  it('keeps every sentence of the session, two interpreters apart', () => {
    const s = new CaptionStore(() => 1, at);
    s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Hola' });
    s.receive(TOPICS.captions, { id: '1:1', speaker: 'caller', kind: 'translation', language: 'en', text: 'Hello' });
    // The replacement starts its own numbering at 1: it must not merge with the first interpreter's.
    s.receive(TOPICS.captions, { id: '2:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Otra vez' });
    for (let i = 2; i <= 40; i++) s.receive(TOPICS.captions, { id: `2:${i}`, speaker: 'operator', kind: 'source', language: 'en', text: `Line ${i}` });
    const keys = s.state.captions.map((c) => c.key);
    expect(keys.slice(0, 3)).toEqual(['1:1', '2:1', '2:2']);
    expect(s.state.captions).toHaveLength(41);
    expect(s.get('1:1')).toMatchObject({ source: 'Hola', translation: 'Hello', outcome: 'sent', attempt: 1, id: 1, sourceLanguage: 'es', translationLanguage: 'en' });
    expect(s.get('2:1')).toMatchObject({ source: 'Otra vez', outcome: 'pending', attempt: 2 });
  });

  it('keys old numeric ids by the bridge attempt at first receipt', () => {
    let attempt = 1;
    const s = new CaptionStore(() => attempt, at);
    s.receive(TOPICS.captions, { id: 1, speaker: 'caller', kind: 'source', text: 'Uno' });
    attempt = 2;
    s.receive(TOPICS.captions, { id: 1, speaker: 'caller', kind: 'translation', text: 'One' });
    expect(s.get('1:1')).toMatchObject({ source: 'Uno', translation: 'One' });
  });

  it('has one interim slot per speaker, and a final clears only its own', () => {
    const s = new CaptionStore(() => 1, at);
    s.receive(TOPICS.captions, { id: '1:0', speaker: 'caller', kind: 'interim', text: 'Tomo qui' });
    s.receive(TOPICS.captions, { id: '1:0', speaker: 'operator', kind: 'interim', text: 'Yes, ta' });
    expect(s.state.interim.caller?.text).toBe('Tomo qui');
    expect(s.state.interim.operator?.text).toBe('Yes, ta');
    s.receive(TOPICS.captions, { id: '1:3', speaker: 'operator', kind: 'source', text: 'Yes, take it.' });
    expect(s.state.interim.operator).toBeNull();
    expect(s.state.interim.caller?.text).toBe('Tomo qui');
  });

  it('builds held items from the guard topic, with the text as the fallback', () => {
    const s = new CaptionStore(() => 1, at);
    s.receive(TOPICS.captions, { id: '1:4', speaker: 'caller', kind: 'source', text: 'Son ochocientos cincuenta', voice: 2 });
    s.receive(TOPICS.guard, { captionId: '1:4', attempt: 1, direction: 'caller', outcome: 'held', kind: 'before', reasons: [{ kind: 'numbers', heard: ['850'], translated: ['500'] }] });
    s.receive(TOPICS.captions, { id: '1:4', speaker: 'caller', kind: 'blocked', text: 'Not spoken: numbers: heard [850], translated [500]. Ask them to repeat it, or read it back.' });
    const c = s.get('1:4')!;
    expect(c.outcome).toBe('held');
    expect(c.held).toMatchObject({ kind: 'dose', heard: '850', translated: '500' });
    expect(s.state.voices).toBe(2);

    s.receive(TOPICS.captions, { id: '1:5', speaker: 'operator', kind: 'blocked', text: 'Not spoken: no translation came back. Ask them to repeat it.' });
    expect(s.get('1:5')).toMatchObject({ outcome: 'no_translation', held: { kind: 'service' } });

    const items = attentionOf(s.state.captions, { '1:5': { how: 'asked_repeat', at: 1 } });
    expect(items.map((i) => [i.key, i.kind, i.ack?.how ?? null])).toEqual([
      ['1:5', 'no_translation', 'asked_repeat'],
      ['1:4', 'held', null],
    ]);
  });

  it('gives a flag its kind once the guard reports it', () => {
    const s = new CaptionStore(() => 1, at);
    s.receive(TOPICS.captions, { id: '1:6', speaker: 'operator', kind: 'source', text: 'Read me the number' });
    s.receive(TOPICS.captions, { id: '1:6', speaker: 'operator', kind: 'translation', text: 'Léame el número dos veces' });
    s.receive(TOPICS.captions, { id: '1:6', speaker: 'operator', kind: 'flag', text: 'the translation added "dos veces"' });
    expect(s.get('1:6')?.flag).toMatchObject({ kind: null });
    s.receive(TOPICS.guard, { captionId: '1:6', attempt: 1, direction: 'operator', outcome: 'voiced', kind: 'after', reasons: [] });
    expect(s.get('1:6')?.flag).toMatchObject({ kind: 'after', text: 'the translation added "dos veces"' });
    expect(s.get('1:6')?.outcome).toBe('sent');
  });

  it('marks a sentence played from the playback topic, in either order', () => {
    const s = new CaptionStore(() => 1, at);
    s.receive(TOPICS.captions, { id: '1:7', speaker: 'operator', kind: 'source', text: 'Hi' });
    s.receive(TOPICS.playback, { captionId: '1:7', phase: 'played' });
    s.receive(TOPICS.captions, { id: '1:7', speaker: 'operator', kind: 'translation', text: 'Hola' });
    expect(s.get('1:7')?.outcome).toBe('played');
  });

  it('counts guard metrics per direction and keeps stage timings', () => {
    const s = new CaptionStore(() => 1, at);
    s.receive(TOPICS.metrics, { type: 'guard', direction: 'caller', voiced: true, retried: false });
    s.receive(TOPICS.metrics, { type: 'guard', direction: 'caller', voiced: true, retried: true });
    s.receive(TOPICS.metrics, { type: 'guard', direction: 'operator', voiced: false, retried: false });
    s.receive(TOPICS.metrics, { type: 'stages', direction: 'operator', stt: 1, commit: 2, llm: 3, tts: 4, queue: 5, total: 15 });
    expect(s.state.guard).toEqual({ caller: { voiced: 1, retried: 1, held: 0 }, operator: { voiced: 0, retried: 0, held: 1 } });
    expect(s.state.timings).toEqual([{ direction: 'operator', stt: 1, commit: 2, llm: 3, tts: 4, queue: 5, total: 15, at: 1000 }]);
  });

  it('keeps the session topic and ignores junk', () => {
    const s = new CaptionStore(() => 1, at);
    expect(s.receive(TOPICS.session, { engine: 's2s', mode: 'translating', attempt: 2, callerLanguage: 'es', guard: false, diarize: false })).toBe(true);
    expect(s.state.session?.engine).toBe('s2s');
    expect(s.receive('captions', null)).toBe(false);
    expect(s.receive('unknown', {})).toBe(false);
  });
});
