import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { channelOf, mixToStereo, RATE } from '../src/mix.ts';

describe('channelOf', () => {
  it("puts the caller's side left and the operator's side right", () => {
    expect(channelOf({ identity: 'sip_+15550100', sip: true, trackName: '' })).toBe('left');
    expect(channelOf({ identity: 'agent-AJ_1', sip: false, trackName: 'to-customer' })).toBe('left');
    expect(channelOf({ identity: 'agent-AJ_2', sip: false, trackName: 'roomio_audio' })).toBe('left'); // the AI intake
    expect(channelOf({ identity: 'operator', sip: false, trackName: 'mic' })).toBe('right');
    expect(channelOf({ identity: 'agent-AJ_1', sip: false, trackName: 'to-operator' })).toBe('right');
    expect(channelOf({ identity: 'someone', sip: false, trackName: 'x' })).toBe('both');
  });
});

describe('mixToStereo', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'mix-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const part = (name: string, samples: number[]) => {
    const path = join(dir, name);
    writeFileSync(path, Buffer.from(Int16Array.from(samples).buffer));
    return path;
  };
  const frames = (wav: Buffer) => {
    const out: Array<[number, number]> = [];
    for (let o = 44; o < wav.length; o += 4) out.push([wav.readInt16LE(o), wav.readInt16LE(o + 2)]);
    return out;
  };

  it('writes one stereo WAV: each side to its channel, unknown to both, the shorter part padded with silence', () => {
    const out = join(dir, 'call.wav');
    const seconds = mixToStereo(
      [
        { path: part('caller', [100, 200, 300]), channel: 'left' },
        { path: part('operator', [-5, -6]), channel: 'right' },
        { path: part('other', [1, 1, 1]), channel: 'both' },
      ],
      out,
    );
    const wav = readFileSync(out);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt16LE(22)).toBe(2); // stereo
    expect(wav.readUInt32LE(24)).toBe(RATE);
    expect(wav.readUInt32LE(40)).toBe(3 * 4);
    expect(frames(wav)).toEqual([
      [101, -4],
      [201, -5],
      [301, 1],
    ]);
    expect(seconds).toBeCloseTo(3 / RATE);
  });

  it('two voices at once on one side are summed and clipped, never wrapped', () => {
    const out = join(dir, 'loud.wav');
    mixToStereo(
      [
        { path: part('a', [30000, -30000]), channel: 'left' },
        { path: part('b', [30000, -30000]), channel: 'left' },
      ],
      out,
    );
    expect(frames(readFileSync(out))).toEqual([
      [32767, 0],
      [-32768, 0],
    ]);
  });

  it('mixes a call longer than one read', () => {
    const out = join(dir, 'long.wav');
    const n = RATE + 10;
    mixToStereo([{ path: part('long', Array.from({ length: n }, (_, i) => i % 100)), channel: 'right' }], out);
    const f = frames(readFileSync(out));
    expect(f).toHaveLength(n);
    expect(f.at(-1)).toEqual([0, (n - 1) % 100]);
  });
});
