/**
 * One call, one file. While a call runs each audio track is written as a raw part (mono, 16-bit, on the
 * room's clock); when the call ends the parts are mixed into a single stereo WAV and deleted:
 *
 *   left   the caller's side: their phone line, and everything they heard (the AI intake, and the
 *          interpreter's output to them, `to-customer`)
 *   right  the operator's side: their mic, and the interpreter's output to them (`to-operator`)
 *
 * Two channels rather than one mono mix: in one channel the original speech and both translations
 * would play over each other. Anything not known lands in both channels, so nothing is lost.
 */
import { closeSync, openSync, readSync, statSync, writeSync } from 'node:fs';

export const RATE = 48_000;
export type Channel = 'left' | 'right' | 'both';

/** Which side of the call a track belongs to. */
export function channelOf(t: { identity: string; sip: boolean; trackName: string }): Channel {
  if (t.sip) return 'left'; // the phone line
  if (t.identity === 'operator') return 'right';
  if (t.trackName === 'to-customer') return 'left';
  if (t.trackName === 'to-operator') return 'right';
  if (t.identity.startsWith('agent-')) return 'left'; // the AI intake speaks to the caller only
  return 'both';
}

/** Writes a 44-byte PCM WAV header. */
export function wavHeader(frames: number, channels: number, rate = RATE): Buffer {
  const bytes = frames * channels * 2;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + bytes, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(bytes, 40);
  return h;
}

const CHUNK = RATE; // one second of samples per read

/**
 * Mixes raw mono parts into one stereo WAV at `out`, a second at a time (a long call never sits in
 * memory). Parts shorter than the longest are silent at their end. Returns the length in seconds.
 */
export function mixToStereo(parts: Array<{ path: string; channel: Channel }>, out: string): number {
  const frames = Math.max(0, ...parts.map((p) => Math.floor(statSync(p.path).size / 2)));
  const fds = parts.map((p) => openSync(p.path, 'r'));
  const fd = openSync(out, 'w');
  try {
    writeSync(fd, wavHeader(frames, 2));
    const input = Buffer.alloc(CHUNK * 2);
    for (let start = 0; start < frames; start += CHUNK) {
      const n = Math.min(CHUNK, frames - start);
      const left = new Int32Array(n);
      const right = new Int32Array(n);
      parts.forEach((p, i) => {
        const got = readSync(fds[i]!, input, 0, n * 2, start * 2) / 2;
        for (let s = 0; s < got; s++) {
          const v = input.readInt16LE(s * 2);
          if (p.channel !== 'right') left[s]! += v;
          if (p.channel !== 'left') right[s]! += v;
        }
      });
      const outBuf = Buffer.alloc(n * 4);
      for (let s = 0; s < n; s++) {
        outBuf.writeInt16LE(clip(left[s]!), s * 4);
        outBuf.writeInt16LE(clip(right[s]!), s * 4 + 2);
      }
      writeSync(fd, outBuf);
    }
  } finally {
    closeSync(fd);
    fds.forEach((f) => closeSync(f));
  }
  return frames / RATE;
}

const clip = (v: number) => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);
