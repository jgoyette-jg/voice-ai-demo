/**
 * Finds sounds in a tone-test recording that are not the expected tone.
 *   analyze.ts file.wav [expectedHz=2000]
 * Reads 16-bit mono WAV. Prints events, then a per-band summary.
 */
import { readFileSync } from 'node:fs';

const [file, expected = '2000'] = process.argv.slice(2);
if (!file) throw new Error('usage: analyze.ts file.wav [expectedHz]');
const f0 = Number(expected);
const buf = readFileSync(file);
const rate = buf.readUInt32LE(24);
const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset + 44));
const SIZE = Math.round(rate * 0.05); // 50 ms window: 20 Hz resolution, 60 ms steps would miss clicks
const HOP = Math.round(rate * 0.025);
const hann = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (SIZE - 1)));

function amplitude(start: number, freq: number): number {
  const c = 2 * Math.cos((2 * Math.PI * freq) / rate);
  let a = 0;
  let b = 0;
  for (let i = 0; i < SIZE; i++) [a, b] = [pcm[start + i]! * hann[i]! + c * a - b, a];
  return (4 * Math.sqrt(Math.max(0, a * a + b * b - c * a * b))) / SIZE; // Hann halves the amplitude
}

const freqs: number[] = [];
for (let f = 100; f <= 3900; f += 20) freqs.push(f);
interface Row { t: number; main: number; off: number; offHz: number; hz1000: number }
const rows: Row[] = [];
for (let s = 0; s + SIZE < pcm.length; s += HOP) {
  let off = 0;
  let offHz = 0;
  let main = 0;
  let hz1000 = 0;
  for (const f of freqs) {
    const a = amplitude(s, f);
    if (Math.abs(f - f0) <= 100) main = Math.max(main, a);
    else if (a > off) [off, offHz] = [a, f];
    if (f === 1000) hz1000 = a;
  }
  rows.push({ t: s / rate, main, off, offHz, hz1000 });
}

// Everything is relative to the steady tone, so tapes with different gain compare directly.
const ref = rows.map((r) => r.main).sort((a, b) => a - b)[Math.floor(rows.length * 0.5)]!;
const db = (x: number) => (20 * Math.log10(Math.max(x, 0.5) / ref)).toFixed(0).padStart(4);
const first = rows.findIndex((r) => r.main > ref / 2);
const last = rows.findLastIndex((r) => r.main > ref / 2);
console.log(`${file}: ${(pcm.length / rate).toFixed(1)} s, steady ${f0} Hz level ${ref.toFixed(0)}, tone from ${rows[first]?.t.toFixed(2)} to ${rows[last]?.t.toFixed(2)} s`);

const body = rows.slice(first, last + 1);
let open: Row[] = [];
const flush = () => {
  if (!open.length) return;
  const worst = open.reduce((a, b) => (b.off > a.off ? b : a));
  const dip = Math.min(...open.map((r) => r.main));
  const peak1000 = Math.max(...open.map((r) => r.hz1000));
  console.log(
    `  ${open[0]!.t.toFixed(2)}-${(open.at(-1)!.t + SIZE / rate).toFixed(2)} s  strongest other ${worst.offHz} Hz ${db(worst.off)} dB | 1000 Hz ${db(peak1000)} dB | tone dips to ${db(dip)} dB`,
  );
  open = [];
};
for (const r of body) {
  if (r.off > ref / 30 || r.main < ref / 2) open.push(r);
  else flush();
}
flush();
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
console.log(`  median: 1000 Hz ${db(median(body.map((r) => r.hz1000)))} dB, strongest other ${db(median(body.map((r) => r.off)))} dB`);
// A click spreads across all frequencies for one window; a leaked tone persists.
let held = { level: 0, t: 0 };
for (let i = 0; i + 7 <= body.length; i++) {
  const level = Math.min(...body.slice(i, i + 7).map((r) => r.hz1000));
  if (level > held.level) held = { level, t: body[i]!.t };
}
const inGaps = body.filter((r) => r.main < ref / 100).map((r) => r.hz1000);
console.log(`  1000 Hz sustained for 200 ms: at most ${db(held.level)} dB (at ${held.t.toFixed(2)} s)`);
if (inGaps.length) console.log(`  while the tone was absent (${inGaps.length} windows): 1000 Hz median ${db(median(inGaps))} dB, peak ${db(Math.max(...inGaps))} dB`);
console.log(`  peak:   1000 Hz ${db(Math.max(...body.map((r) => r.hz1000)))} dB, strongest other ${db(Math.max(...body.map((r) => r.off)))} dB`);
