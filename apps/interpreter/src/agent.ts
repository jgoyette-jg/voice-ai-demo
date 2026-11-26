import { type JobContext, defineAgent } from '@livekit/agents';
import { type RemoteParticipant, ParticipantKind, type Room, RoomEvent } from '@livekit/rtc-node';
import { Audience } from './audience.ts';
import { OPERATOR, runLeg } from './bridge.ts';
import { onHangup } from './hangup.ts';
import { forceResume, toneSwap } from './selfTest.ts';

const CALLER_TIMEOUT_MS = 30_000;

/**
 * Interprets between the phone customer and the operator, both in the call room. Track permissions
 * keep each side to its own audio: the customer hears only `to-customer`, the operator only
 * `to-operator`, and the operator's browser locks its mic to the interpreter.
 */
export default defineAgent({
  entry: async (ctx: JobContext) => {
    const room = ctx.room;
    await ctx.connect();
    const audience = Audience.lock(room); // before anything is published
    ctx.addShutdownCallback(async () => audience.close());

    const caller = await phoneLeg(room);
    if (!caller) return ctx.shutdown('no caller');
    // This job never deletes the room: after a handoff that would hang up on the customer.
    onHangup(room, caller.identity, () => {
      console.log('customer hung up');
      ctx.shutdown('customer hung up');
    });
    audience.allow([
      { identity: caller.identity, tracks: ['to-customer'] },
      { identity: OPERATOR, tracks: ['to-operator'] },
    ]);

    const testing = process.env.INTERPRETER_TEST?.startsWith('tone') ?? false;
    const stops = [
      await runLeg({ from: room, speaker: OPERATOR, to: room, trackName: 'to-customer', process: testing ? toneSwap : undefined }),
      await runLeg({ from: room, speaker: caller.identity, to: room, trackName: 'to-operator' }),
    ];
    ctx.addShutdownCallback(async () => stops.forEach((stop) => stop()));
    console.log(`interpreting in ${room.name}${testing ? ' (tone test)' : ''}`);
    if (process.env.INTERPRETER_TEST === 'tone') void forceResume(room).catch(console.error);
  },
});

function phoneLeg(room: Room): Promise<RemoteParticipant | null> {
  return new Promise((resolve) => {
    const done = (p: RemoteParticipant | null) => {
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantConnected, check);
      resolve(p);
    };
    const check = (p: RemoteParticipant) => {
      if (p.kind === ParticipantKind.SIP) done(p);
    };
    const timer = setTimeout(() => done(null), CALLER_TIMEOUT_MS);
    room.on(RoomEvent.ParticipantConnected, check);
    room.remoteParticipants.forEach(check);
  });
}
