import { describe, expect, it } from 'vitest';
import { consoleLine } from './logLine.ts';

const json = (o: Record<string, unknown>) => JSON.stringify(o);

describe('consoleLine', () => {
  it('hides debug and info', () => {
    expect(consoleLine(json({ level: 30, msg: 'hello' }))).toBeNull();
  });

  it('shows a warning by its message, however long the line, with where it came from', () => {
    const padding = 'x'.repeat(2000);
    const out = consoleLine(json({ level: 40, time: 1, pid: 1, 'code.file.path': padding, room_id: 'RM_1', jobID: 'AJ_1', msg: 'speech interrupted' }));
    expect(out).toBe('WARN speech interrupted (room_id=RM_1 jobID=AJ_1)');
  });

  it('shows an error with its type, message and the top of its stack', () => {
    const stack = 'Error: track gone\n    at a (x.ts:1)\n    at b (x.ts:2)\n    at c (x.ts:3)\n    at d (x.ts:4)\n    at e (x.ts:5)';
    const out = consoleLine(json({ level: 50, msg: 'room io failed', err: { type: 'Error', message: 'track gone', stack } }))!;
    expect(out).toContain('ERROR room io failed');
    expect(out).toContain('Error: track gone');
    expect(out).toContain('at d (x.ts:4)');
    expect(out).not.toContain('at e (x.ts:5)');
  });

  it('shows plain lines and broken JSON whole', () => {
    expect(consoleLine('api listening on http://127.0.0.1:8787')).toBe('api listening on http://127.0.0.1:8787');
    expect(consoleLine('{"level":50, not json')).toBe('{"level":50, not json');
  });
});
