import { ConnectionState, type Room, RoomEvent } from '@livekit/rtc-node';

/**
 * Calls back once when a participant is really gone.
 *
 * During our own full reconnect the SDK reports everyone else as disconnected, so absence only
 * counts while we are connected. A hangup during the gap produces no second event, hence the
 * re-check on Reconnected. `room.isConnected` is no help: it stays true while reconnecting.
 */
export function onHangup(room: Room, identity: string, callback: () => void): void {
  const check = () => {
    if (room.connectionState !== ConnectionState.CONN_CONNECTED || room.remoteParticipants.has(identity)) return;
    room.off(RoomEvent.ParticipantDisconnected, check);
    room.off(RoomEvent.Reconnected, check);
    callback();
  };
  room.on(RoomEvent.ParticipantDisconnected, check);
  room.on(RoomEvent.Reconnected, check);
  check();
}
