import { inference } from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';

/**
 * The bilingual greeting, each part in a voice native to its language: an English voice cannot
 * pronounce "Para español" (speech-to-text heard "Para Esponyol"). Rendered once per worker process
 * and reused, so the greeting also does not wait on text-to-speech.
 */
const PARTS: Array<{ text: string; voice: string; language: string }> = [
  { text: 'Thanks for calling Riverside Clinic.', voice: 'Ashley', language: 'en' },
  { text: 'Para español, hable en español.', voice: 'Diego', language: 'es' },
  { text: 'How can I help you today?', voice: 'Ashley', language: 'en' },
];
export const GREETING_TEXT = PARTS.map((p) => p.text).join(' ');

let rendered: Promise<AudioFrame[]> | undefined;

async function render(): Promise<AudioFrame[]> {
  const frames: AudioFrame[] = [];
  for (const part of PARTS) {
    const tts = new inference.TTS({ model: 'inworld/inworld-tts-2-flash', voice: part.voice, language: part.language as never });
    const stream = tts.stream();
    stream.pushText(part.text);
    stream.flush();
    stream.endInput();
    for await (const ev of stream) if (typeof ev !== 'symbol') frames.push(ev.frame);
    await tts.close();
  }
  return frames;
}

/** The greeting as audio for `session.say(text, { audio })`; undefined if it could not be rendered. */
export async function greetingAudio(): Promise<ReadableStream<AudioFrame> | undefined> {
  rendered ??= render();
  try {
    const frames = await rendered;
    return new ReadableStream<AudioFrame>({
      start(controller) {
        for (const f of frames) controller.enqueue(f);
        controller.close();
      },
    });
  } catch (err) {
    rendered = undefined; // try again next call; this one is spoken by the live voice instead
    console.error('could not render the greeting', err);
    return undefined;
  }
}
