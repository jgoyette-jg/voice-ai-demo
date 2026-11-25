/**
 * Tracks the exact frequency of a steady tone over time. Reads 16-bit mono WAV.
 *   pitch.ts file.wav [expectedHz=2000]
 * Frequency comes from the phase advance between adjacent 10 ms windows, so it resolves well under
 * 1 Hz on a clean tone; windows whose level is changing or low are marked rather than trusted.
 */
import { readFileSync } from 'node:fs';

const [file, expected = '2000'] = process.argv.slice(2);
if (!file) throw new Error('usage: pitch.ts file.wav [expectedHz]');
const f0 = Number(expected);
const buf = readFileSync(file);
const rate = buf.readUInt32LE(24);
const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset + 44));
const W = rate / 100;

function at(start: number): { amp: number; phase: number } {
  let re = 0;
  let im = 0;
  for (let i = 0; i < W; i++) {
    const p = (2 * Math.PI * f0 * (start + i)) / rate;
    re += pcm[start + i]! * Math.cos(p);
    im -= pcm[start + i]! * Math.sin(p);
  }
  return { amp: (2 * Math.hypot(re, im)) / W, phase: Math.atan2(im, re) };
}

interface Row { t: number; amp: number; hz: number }
const rows: Row[] = [];
let prev = at(0);
for (let s = W; s + W <= pcm.length; s += W) {
  const cur = at(s);
  let d = cur.phase - prev.phase;
  d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
  rows.push({ t: s / rate, amp: Math.min(cur.amp, prev.amp), hz: f0 + (d * rate) / (2 * Math.PI * W) });
  prev = cur;
}
const ref = rows.map((r) => r.amp).sort((a, b) => a - b)[rows.length >> 1]!;
const solid = rows.filter((r) => r.amp > ref * 0.9);
const hz = solid.map((r) => r.hz).sort((a, b) => a - b);
const q = (p: number) => hz[Math.floor((hz.length - 1) * p)]!.toFixed(2);
console.log(`${file}\n  steady windows ${solid.length}: frequency p1 ${q(0.01)}  median ${q(0.5)}  p99 ${q(0.99)} Hz`);

// Runs of windows off-pitch by more than 2 Hz while the tone is present.
let run: Row[] = [];
const flush = () => {
  if (run.length >= 2) {
    const mean = run.reduce((s, r) => s + r.hz, 0) / run.length;
    const level = (20 * Math.log10(run.reduce((s, r) => s + r.amp, 0) / run.length / ref)).toFixed(1);
    console.log(`  ${run[0]!.t.toFixed(2)}-${(run.at(-1)!.t + 0.01).toFixed(2)} s  ${run.length * 10} ms  mean ${mean.toFixed(1)} Hz  min ${Math.min(...run.map((r) => r.hz)).toFixed(1)}  max ${Math.max(...run.map((r) => r.hz)).toFixed(1)}  level ${level} dB`);
  }
  run = [];
};
for (const r of rows) {
  if (r.amp > ref * 0.1 && Math.abs(r.hz - f0) > 2) run.push(r);
  else flush();
}
flush();

// Mean pitch and level in the 1 s after each resume, against the whole recording.
for (let i = 5; i < rows.length; i++) {
  if (rows[i]!.amp > ref * 0.5 && rows.slice(i - 5, i).every((r) => r.amp < ref * 0.1)) {
    const after = rows.slice(i + 2, i + 102).filter((r) => r.amp > ref * 0.5);
    const mean = after.reduce((s, r) => s + r.hz, 0) / after.length;
    const mid = rows.slice(i + 2, i + 12).filter((r) => r.amp > ref * 0.5);
    const early = mid.reduce((s, r) => s + r.hz, 0) / mid.length;
    console.log(`  resume at ${rows[i]!.t.toFixed(2)} s: first 100 ms ${early.toFixed(2)} Hz, first 1 s ${mean.toFixed(2)} Hz, level ${(20 * Math.log10(after.reduce((s, r) => s + r.amp, 0) / after.length / ref)).toFixed(1)} dB`);
  }
}
