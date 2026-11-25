/** Phone isolation test, enabled only by INTERPRETER_TEST=tone, or tone-steady for no forced reconnects. */
import { AudioFrame, type Room, RoomEvent, SimulateScenarioKind } from '@livekit/rtc-node';
import { SAMPLE_RATE } from './bridge.ts';

export function tone(freq: number): () => AudioFrame {
  const n = SAMPLE_RATE / 100; // 10 ms
  let phase = 0;
  return () => {
    const data = new Int16Array(n);
    for (let i = 0; i < n; i++) data[i] = Math.sin((2 * Math.PI * freq * phase++) / SAMPLE_RATE) * 8000;
    return new AudioFrame(data, SAMPLE_RATE, 1, n);
  };
}

/** Stand-in for STT/LLM/TTS: emits its own tone for as long as it hears someone. */
export const toneAs = (freq: number) => {
  const next = tone(freq);
  return async function* (frames: AsyncIterable<AudioFrame>): AsyncIterable<AudioFrame> {
    let held = 0;
    for await (const f of frames) {
      held += f.samplesPerChannel;
      for (; held >= SAMPLE_RATE / 100; held -= SAMPLE_RATE / 100) yield next();
    }
  };
};

/** The customer should hear only this, never the operator's 1000 Hz. */
export const toneSwap = (frames: AsyncIterable<AudioFrame>) => toneAs(2000)(frames);

/**
 * Room A gets a resume, not a full reconnect: a full reconnect replaces the agent participant, and
 * the job is terminated with it. Recovering means dispatching a new interpreter (not built yet).
 */
export async function forceReconnects(a: Room, b: Room, everyMs = 12_000): Promise<void> {
  const steps = [
    ['A', a, SimulateScenarioKind.SIMULATE_SIGNAL_RECONNECT, 'resume'],
    ['B', b, SimulateScenarioKind.SIMULATE_FULL_RECONNECT, 'full reconnect'],
  ] as const;
  for (const [label, room, scenario, what] of steps) {
    await new Promise((r) => setTimeout(r, everyMs));
    if (!room.isConnected) return;
    room.once(RoomEvent.Reconnected, () => console.log(`${Date.now()} interpreter ${label}: reconnected`));
    console.log(`${Date.now()} interpreter ${label}: forcing ${what}`);
    await room.simulateScenario(scenario);
  }
}
