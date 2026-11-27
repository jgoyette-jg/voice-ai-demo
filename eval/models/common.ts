import { initializeLogger } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

initializeLogger({ pretty: false, level: 'error' });

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : NaN;
};
export const p = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))]! : NaN;
};

/** Synthetic clinic-call phrases. Numbers, doses and dates are what the guard checks later. */
export const PHRASES = [
  { id: 'en1', lang: 'en', text: "Hi, I'm calling about my appointment on Tuesday at three thirty." },
  { id: 'en2', lang: 'en', text: 'I need a refill of my metformin, five hundred milligrams twice a day.' },
  { id: 'en3', lang: 'en', text: 'Can I talk to a nurse? My chest has been hurting since last night.' },
  { id: 'en4', lang: 'en', text: 'My date of birth is March fourth, nineteen eighty two.' },
  { id: 'es1', lang: 'es', text: 'Hola, llamo por mi cita del martes a las tres y media.' },
  { id: 'es2', lang: 'es', text: 'Necesito una receta de metformina, quinientos miligramos dos veces al día.' },
  { id: 'es3', lang: 'es', text: '¿Puedo hablar con una enfermera? Me duele el pecho desde anoche.' },
  { id: 'es4', lang: 'es', text: 'Mi fecha de nacimiento es el cuatro de marzo de mil novecientos ochenta y dos.' },
] as const;
export type Phrase = (typeof PHRASES)[number];

/** 16-bit mono WAV. */
export function writeWav(path: string, samples: Int16Array, rate: number): void {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + samples.length * 2, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(samples.length * 2, 40);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.concat([h, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]));
}

export function readWav(path: string): { samples: Int16Array; rate: number } {
  const b = readFileSync(path);
  let o = 12;
  let rate = 0;
  while (o < b.length) {
    const id = b.toString('ascii', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    if (id === 'fmt ') rate = b.readUInt32LE(o + 12);
    if (id === 'data') {
      const data = b.subarray(o + 8, o + 8 + size);
      return { samples: new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)), rate };
    }
    o += 8 + size + (size % 2);
  }
  throw new Error(`no data chunk in ${path}`);
}

/** 20 ms frames of a mono signal. */
export function* frames(samples: Int16Array, rate: number): Generator<AudioFrame> {
  const n = rate / 50;
  for (let i = 0; i < samples.length; i += n) {
    const chunk = new Int16Array(n);
    chunk.set(samples.subarray(i, i + n));
    yield new AudioFrame(chunk, rate, 1, n);
  }
}

/** Word error rate over normalized words. */
export function wer(ref: string, hyp: string): number {
  const norm = (s: string) =>
    s
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
      .split(/\s+/)
      .filter(Boolean);
  const r = norm(ref);
  const h = norm(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)] as number[]);
  for (let j = 1; j <= h.length; j++) d[0]![j] = j;
  for (let i = 1; i <= r.length; i++)
    for (let j = 1; j <= h.length; j++)
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1));
  return r.length ? d[r.length]![h.length]! / r.length : 0;
}

export function saveResults(name: string, data: unknown): string {
  const path = `eval/results/${name}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
  mkdirSync('eval/results', { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2));
  return path;
}

/** Runs async tasks with a concurrency limit (LiveKit Inference allows 5 at once on this plan). */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}
