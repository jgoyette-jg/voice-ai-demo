import { EventEmitter } from 'node:events';
import { ConnectionState, type Room, RoomEvent } from '@livekit/rtc-node';
import { beforeEach, expect, it, vi } from 'vitest';
import { onHangup } from '../src/hangup.ts';

class FakeRoom extends EventEmitter {
  connectionState = ConnectionState.CONN_CONNECTED;
  remoteParticipants = new Map([['caller', {}], ['other', {}]]);
  leave(identity = 'caller') {
    this.remoteParticipants.delete(identity);
    this.emit(RoomEvent.ParticipantDisconnected, { identity });
  }
  // Event order as measured on LiveKit Cloud.
  startReconnect() {
    this.connectionState = ConnectionState.CONN_RECONNECTING;
    for (const id of [...this.remoteParticipants.keys()]) this.leave(id);
  }
  finishReconnect(present: string[]) {
    for (const id of present) this.remoteParticipants.set(id, {});
    this.connectionState = ConnectionState.CONN_CONNECTED;
    this.emit(RoomEvent.Reconnected);
  }
}

let room: FakeRoom;
const hungUp = vi.fn();
beforeEach(() => {
  room = new FakeRoom();
  hungUp.mockReset();
  onHangup(room as unknown as Room, 'caller', hungUp);
});

it('reports a real hangup', () => {
  room.leave();
  expect(hungUp).toHaveBeenCalledTimes(1);
});

it('ignores other participants leaving', () => {
  room.leave('other');
  expect(hungUp).not.toHaveBeenCalled();
});

it('our own reconnect is not a hangup', () => {
  room.startReconnect();
  room.finishReconnect(['caller', 'other']);
  expect(hungUp).not.toHaveBeenCalled();
});

it('detects a caller who hung up while we were reconnecting', () => {
  room.startReconnect();
  expect(hungUp).not.toHaveBeenCalled();
  room.finishReconnect(['other']);
  expect(hungUp).toHaveBeenCalledTimes(1);
});

it('reports a hangup after a reconnect, once', () => {
  room.startReconnect();
  room.finishReconnect(['caller']);
  room.leave();
  room.startReconnect();
  room.finishReconnect([]);
  expect(hungUp).toHaveBeenCalledTimes(1);
});

it('reports a caller who had already left', () => {
  const late = new FakeRoom();
  late.remoteParticipants.delete('caller');
  const cb = vi.fn();
  onHangup(late as unknown as Room, 'caller', cb);
  expect(cb).toHaveBeenCalledTimes(1);
});
