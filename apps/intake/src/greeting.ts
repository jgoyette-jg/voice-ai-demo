import type { Pack, PackBody } from '@desk/packs';
import { inference } from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';

/**
 * The bilingual greeting, each part in a voice native to its language: an English voice cannot
 * pronounce "Para español" (speech-to-text heard "Para Esponyol"). Rendered once per worker process
 * and reused, so the greeting also does not wait on text-to-speech.
 */
/** The greeting as the agent's transcript records it. */
export const greetingText = (body: PackBody) => body.intake.greeting.map((g) => g.text).join(' ');

const rendered = new Map<string, Promise<AudioFrame[]>>();

async function render(pack: Pack): Promise<AudioFrame[]> {
  const frames: AudioFrame[] = [];
  for (const part of pack.body.intake.greeting) {
    const tts = new inference.TTS({ model: 'inworld/inworld-tts-2-flash', voice: pack.body.voices[part.language], language: part.language as never });
    const stream = tts.stream();
    stream.pushText(part.text);
    stream.flush();
    stream.endInput();
    for await (const ev of stream) if (typeof ev !== 'symbol') frames.push(ev.frame);
    await tts.close();
  }
  return frames;
}

/** Renders a version's greeting now (when it is published), so its first call does not wait for it. */
export function prerender(pack: Pack): void {
  const key = `${pack.id}@${pack.version}`;
  if (!rendered.has(key)) rendered.set(key, render(pack));
  rendered.get(key)!.catch(() => rendered.delete(key));
}

/** The greeting as audio for `session.say(text, { audio })`; undefined if it could not be rendered. */
export async function greetingAudio(pack: Pack): Promise<ReadableStream<AudioFrame> | undefined> {
  prerender(pack);
  try {
    const frames = await rendered.get(`${pack.id}@${pack.version}`)!;
    return new ReadableStream<AudioFrame>({
      start(controller) {
        for (const f of frames) controller.enqueue(f);
        controller.close();
      },
    });
  } catch (err) {
    rendered.delete(`${pack.id}@${pack.version}`); // try again next call; this one is spoken by the live voice instead
    console.error('could not render the greeting', err);
    return undefined;
  }
}
