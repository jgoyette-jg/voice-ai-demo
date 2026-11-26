import { EventEmitter } from 'node:events';
import { type Room, RoomEvent } from '@livekit/rtc-node';
import { beforeEach, expect, it } from 'vitest';
import { Audience, type Permission } from '../src/audience.ts';

class FakeRoom extends EventEmitter {
  localParticipant = { trackPublications: new Map<string, { name: string; sid: string }>() };
  publish(name: string, sid: string) {
    this.localParticipant.trackPublications.set(sid, { name, sid });
    this.emit(RoomEvent.LocalTrackPublished);
  }
  republish(name: string, sid: string) {
    for (const [k, v] of this.localParticipant.trackPublications) if (v.name === name) this.localParticipant.trackPublications.delete(k);
    this.localParticipant.trackPublications.set(sid, { name, sid });
    this.emit(RoomEvent.LocalTrackRepublished);
  }
}

let room: FakeRoom;
let sent: Permission[][];
let audience: Audience;
const last = () => sent.at(-1);
beforeEach(() => {
  room = new FakeRoom();
  sent = [];
  audience = Audience.lock(room as unknown as Room, (_r, p) => sent.push(p));
});

it('denies everyone as soon as it is locked', () => {
  expect(sent).toEqual([[]]);
});

it('a grant for a track not yet published grants nothing until it is published', () => {
  audience.allow([{ identity: 'caller', tracks: ['to-customer'] }]);
  expect(last()).toEqual([]);
  room.publish('to-customer', 'TR_1');
  expect(last()).toEqual([{ participantIdentity: 'caller', allowAll: false, allowedTrackSids: ['TR_1'] }]);
});

it('each audience gets only its own track', () => {
  room.publish('to-customer', 'TR_1');
  room.publish('to-operator', 'TR_2');
  audience.allow([{ identity: 'caller', tracks: ['to-customer'] }, { identity: 'operator', tracks: ['to-operator'] }, 'supervisor']);
  expect(last()).toEqual([
    { participantIdentity: 'caller', allowAll: false, allowedTrackSids: ['TR_1'] },
    { participantIdentity: 'operator', allowAll: false, allowedTrackSids: ['TR_2'] },
    { participantIdentity: 'supervisor', allowAll: true, allowedTrackSids: [] },
  ]);
});

it('follows a republished track to its new sid', () => {
  room.publish('to-customer', 'TR_1');
  audience.allow([{ identity: 'caller', tracks: ['to-customer'] }]);
  room.republish('to-customer', 'TR_9');
  expect(last()).toEqual([{ participantIdentity: 'caller', allowAll: false, allowedTrackSids: ['TR_9'] }]);
});

it('narrowing the audience revokes', () => {
  audience.allow(['operator', 'caller']);
  audience.allow(['operator']);
  expect(last()).toEqual([{ participantIdentity: 'operator', allowAll: true, allowedTrackSids: [] }]);
});
