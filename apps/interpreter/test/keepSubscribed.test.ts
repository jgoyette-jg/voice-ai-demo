import { EventEmitter } from 'node:events';
import { ConnectionState, type Room, TrackKind } from '@livekit/rtc-node';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keepSubscribed } from '../src/bridge.ts';

class FakePub {
  kind = TrackKind.KIND_AUDIO;
  calls: boolean[] = [];
  constructor(
    public sid: string,
    public subscribed: boolean,
  ) {}
  setSubscribed(v: boolean) {
    this.calls.push(v);
  }
}
class FakeRoom extends EventEmitter {
  connectionState = ConnectionState.CONN_CONNECTED;
  remoteParticipants = new Map<string, { trackPublications: Map<string, FakePub> }>();
}

let room: FakeRoom;
let stop: () => void;
const add = (identity: string, pub: FakePub) => room.remoteParticipants.set(identity, { trackPublications: new Map([[pub.sid, pub]]) });
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  room = new FakeRoom();
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
});

it('leaves a subscribed track alone', () => {
  const pub = new FakePub('TR_1', true);
  add('operator', pub);
  stop = keepSubscribed(room as unknown as Room, 'operator');
  vi.advanceTimersByTime(5000);
  expect(pub.calls).toEqual([]);
});

it('turns a lost subscription off and on again, after a grace tick', () => {
  const pub = new FakePub('TR_1', false);
  add('operator', pub);
  stop = keepSubscribed(room as unknown as Room, 'operator');
  vi.advanceTimersByTime(500);
  expect(pub.calls).toEqual([]); // could still be subscribing
  vi.advanceTimersByTime(1000);
  expect(pub.calls).toEqual([false, true]);
});

it('a subscription that completes during the grace tick is not toggled', () => {
  const pub = new FakePub('TR_1', false);
  add('operator', pub);
  stop = keepSubscribed(room as unknown as Room, 'operator');
  vi.advanceTimersByTime(500);
  pub.subscribed = true;
  vi.advanceTimersByTime(3000);
  expect(pub.calls).toEqual([]);
});

it('does nothing while reconnecting, or for other participants', () => {
  const op = new FakePub('TR_1', false);
  const other = new FakePub('TR_2', false);
  add('operator', op);
  add('someone', other);
  room.connectionState = ConnectionState.CONN_RECONNECTING;
  stop = keepSubscribed(room as unknown as Room, 'operator');
  vi.advanceTimersByTime(3000);
  expect(op.calls).toEqual([]);
  room.connectionState = ConnectionState.CONN_CONNECTED;
  vi.advanceTimersByTime(1500);
  expect(op.calls).toEqual([false, true]);
  expect(other.calls).toEqual([]);
});
