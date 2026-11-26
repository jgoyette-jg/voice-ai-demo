import { type JobContext, defineAgent } from '@livekit/agents';
import { AudioFrame, type Room } from '@livekit/rtc-node';
import { Audience } from '@desk/interpreter/audience.ts';
import { phoneLeg, SAMPLE_RATE, Sink } from '@desk/interpreter/bridge.ts';
import { deskClient } from '@desk/interpreter/deskClient.ts';
import { onHangup } from '@desk/interpreter/hangup.ts';

/**
 * Placeholder intake (Day 2). It does what the real intake must around the conversation: answers,
 * registers the call, keeps the caller company, offers the call to a person, reports a hangup, and
 * leaves without deleting the room once the interpreter is live. Day 3 replaces the hold tone and the
 * fixed brief with an AgentSession that talks to the caller and writes the brief.
 */
export default defineAgent({
  entry: async (ctx: JobContext) => {
    const room = ctx.room;
    const desk = deskClient();
    if (!desk) throw new Error('API_URL and INTERNAL_TOKEN must be set');
    await ctx.connect();
    const audience = Audience.lock(room);
    await room.localParticipant!.setAttributes({ role: 'intake' });
    ctx.addShutdownCallback(async () => audience.close());

    const caller = await phoneLeg(room);
    if (!caller) return ctx.shutdown('no caller');
    const call = await desk.register(room.name!);
    if (!call) return ctx.shutdown('API unreachable'); // the reconciler cannot see a call it never heard of
    onHangup(room, caller.identity, () => {
      void desk.event(call.id, 'hangup', { type: 'hangup', reason: 'caller' });
      ctx.shutdown('customer hung up');
    });

    // Publishing answers the SIP call. Only the caller may hear the hold tone.
    audience.allow([{ identity: caller.identity, tracks: ['hold'] }]);
    const stopTone = await holdTone(room);
    ctx.addShutdownCallback(async () => stopTone());

    await desk.event(call.id, 'ai-joined', { type: 'ai_joined' });
    await desk.event(call.id, 'person-requested', {
      type: 'person_requested',
      brief: { reason: 'Inbound call. Intake is not built yet: no details collected.', language: 'und', facts: [], openQuestions: [] },
    });

    const stop = desk.heartbeat(call.id, 'intake', 0, () => {
      console.log('interpreter is live; intake leaving');
      ctx.shutdown('handed off');
    });
    ctx.addShutdownCallback(async () => stop());
  },
});

/** A soft 440 Hz beep every 3 s, so the caller knows the line is alive. */
async function holdTone(room: Room): Promise<() => void> {
  const sink = await Sink.publish(room, 'hold');
  const n = SAMPLE_RATE / 100;
  let running = true;
  let k = 0;
  void (async () => {
    while (running) {
      const data = new Int16Array(n);
      const inBeep = k % 300 < 25; // 250 ms of every 3 s
      if (inBeep) for (let i = 0; i < n; i++) data[i] = Math.sin((2 * Math.PI * 440 * (k * n + i)) / SAMPLE_RATE) * 2500;
      k++;
      await sink.write(new AudioFrame(data, SAMPLE_RATE, 1, n));
    }
  })().catch(() => {});
  return () => {
    running = false;
  };
}
