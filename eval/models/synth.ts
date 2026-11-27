import { inference } from '@livekit/agents';

/** Synthesizes once; returns timing and the audio. */
export async function synth(model: string, voice: string, language: string, text: string) {
  const tts = new inference.TTS({ model: model as never, ...(voice ? { voice } : {}), language });
  const stream = tts.stream();
  const t0 = performance.now();
  stream.pushText(text);
  stream.flush();
  stream.endInput();
  let first: number | undefined;
  const chunks: Int16Array[] = [];
  let rate = 0;
  for await (const ev of stream) {
    if (typeof ev === 'symbol') continue;
    first ??= performance.now();
    rate = ev.frame.sampleRate;
    chunks.push(new Int16Array(ev.frame.data));
  }
  const total = performance.now() - t0;
  await tts.close();
  const samples = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) samples.set(c, (o += c.length) - c.length);
  if (first === undefined) throw new Error('no audio');
  return { ttfbMs: first - t0, totalMs: total, audioMs: (samples.length / rate) * 1000, samples, rate };
}
