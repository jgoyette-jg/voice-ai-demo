import { type JobContext, defineAgent } from '@livekit/agents';
import { Audience } from './audience.ts';
import { OPERATOR, phoneLeg, runLeg } from './bridge.ts';
import { deskClient } from './deskClient.ts';
import { onHangup } from './hangup.ts';
import { forceResume, toneSwap } from './selfTest.ts';

/** Sent by the API with each dispatch. Absent when a test harness dispatches directly. */
interface Assignment {
  callId: string;
  attempt: number;
}

/**
 * Interprets between the phone customer and the operator, both in the call room. Track permissions
 * keep each side to its own audio: the customer hears only `to-customer`, the operator only
 * `to-operator`, and the operator's browser locks its mic to the interpreter.
 */
export default defineAgent({
  entry: async (ctx: JobContext) => {
    const room = ctx.room;
    const job: Assignment | undefined = ctx.job.metadata ? JSON.parse(ctx.job.metadata) : undefined;
    const desk = job ? deskClient() : undefined;
    await ctx.connect();
    const audience = Audience.lock(room); // before anything is published
    // Operators grant their mic by this attribute. The pid lets a crash test kill this job.
    await room.localParticipant!.setAttributes({
      role: 'interpreter',
      attempt: String(job?.attempt ?? 0),
      ...(process.env.INTERPRETER_TEST ? { 'test.pid': String(process.pid) } : {}),
    });
    ctx.addShutdownCallback(async () => audience.close());

    // Leave as soon as the API says this interpreter has been replaced, so two never talk at once.
    if (job && desk) {
      const stop = desk.heartbeat(job.callId, 'interpreter', job.attempt, () => {
        console.log(`interpreter ${job.attempt} replaced; leaving`);
        ctx.shutdown('replaced');
      });
      ctx.addShutdownCallback(async () => stop());
    }

    const caller = await phoneLeg(room);
    if (!caller) return ctx.shutdown('no caller');
    // This job never deletes the room: after a handoff that would hang up on the customer.
    onHangup(room, caller.identity, () => {
      console.log('customer hung up');
      if (job) void desk?.event(job.callId, 'hangup', { type: 'hangup', reason: 'caller' });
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
    console.log(`interpreting in ${room.name}${job ? ` (attempt ${job.attempt})` : ''}${testing ? ' (tone test)' : ''}`);
    if (job) await desk?.event(job.callId, `bridge-ready-${job.attempt}`, { type: 'bridge_ready', attempt: job.attempt });
    if (process.env.INTERPRETER_TEST === 'tone') void forceResume(room).catch(console.error);
  },
});
