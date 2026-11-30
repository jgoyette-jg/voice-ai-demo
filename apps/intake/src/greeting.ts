import { inLang, type Pack, type PackBody } from '@desk/packs';
import { makeTTS } from '@desk/interpreter/models.ts';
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

/** One line in one voice, rendered to audio frames. */
export async function renderLine(text: string, language: string, voice: string): Promise<AudioFrame[]> {
  const frames: AudioFrame[] = [];
  const { tts } = makeTTS({ language, voice });
  try {
    const stream = tts.stream();
    stream.pushText(text);
    stream.flush();
    stream.endInput();
    for await (const ev of stream) if (typeof ev !== 'symbol') frames.push(ev.frame);
  } finally {
    await tts.close();
  }
  if (!frames.length) throw new Error('no audio');
  return frames;
}

/** Rendered frames as the audio for `session.say(text, { audio })`. */
export function asAudio(frames: AudioFrame[]): ReadableStream<AudioFrame> {
  return new ReadableStream<AudioFrame>({
    start(controller) {
      for (const f of frames) controller.enqueue(f);
      controller.close();
    },
  });
}

async function render(pack: Pack): Promise<AudioFrame[]> {
  const frames: AudioFrame[] = [];
  for (const part of pack.body.intake.greeting) frames.push(...(await renderLine(part.text, part.language, inLang(pack.body, pack.body.voices, part.language))));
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
    return asAudio(await rendered.get(`${pack.id}@${pack.version}`)!);
  } catch (err) {
    rendered.delete(`${pack.id}@${pack.version}`); // try again next call; this one is spoken by the live voice instead
    console.error('could not render the greeting', err);
    return undefined;
  }
}
