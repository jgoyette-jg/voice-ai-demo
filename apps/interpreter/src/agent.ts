import { type JobContext, defineAgent } from '@livekit/agents';
import { type RemoteParticipant, ParticipantKind, Room, RoomEvent } from '@livekit/rtc-node';
import { AccessToken } from 'livekit-server-sdk';
import { onHangup } from './hangup.ts';
import { deskRoomFor, OPERATOR, runLeg } from './bridge.ts';
import { forceReconnects, toneSwap } from './selfTest.ts';

const CALLER_TIMEOUT_MS = 30_000;

/** Bridges the customer's room (A) and the operator's room (B). The only path between them. */
export default defineAgent({
  entry: async (ctx: JobContext) => {
    const a = ctx.room;
    await ctx.connect();

    const b = new Room();
    ctx.addShutdownCallback(() => b.disconnect());
    await b.connect(process.env.LIVEKIT_URL!, await tokenFor(deskRoomFor(a.name!)), { autoSubscribe: true, dynacast: false });

    const caller = await phoneLeg(a);
    if (!caller) return ctx.shutdown('no caller');
    // This job never deletes a room: after a handoff that would hang up on the customer.
    onHangup(a, caller.identity, () => {
      console.log('customer hung up');
      ctx.shutdown('customer hung up');
    });

    const testing = process.env.INTERPRETER_TEST?.startsWith('tone') ?? false;
    const stops = [
      await runLeg({ from: b, speaker: OPERATOR, to: a, trackName: 'to-customer', process: testing ? toneSwap : undefined }),
      await runLeg({ from: a, speaker: caller.identity, to: b, trackName: 'to-operator' }),
    ];
    ctx.addShutdownCallback(async () => stops.forEach((stop) => stop()));
    console.log(`bridging ${a.name} <-> ${b.name}${testing ? ' (tone test)' : ''}`);
    if (process.env.INTERPRETER_TEST === 'tone') void forceReconnects(a, b).catch(console.error);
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

async function tokenFor(room: string): Promise<string> {
  const token = new AccessToken(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, {
    identity: 'interpreter',
    ttl: '2h',
  });
  token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
  return token.toJwt();
}
