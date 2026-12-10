import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type GateIO, TALK_TAIL_MS, TalkGate } from './talkGate.ts';

let log: string[];
let gate: TalkGate;
const io: GateIO = {
  open: (side, on) => void log.push(`${side} ${on ? 'open' : 'closed'}`),
  turnStarted: (side) => void log.push(`${side} turn started`),
  turnEnded: (side) => void log.push(`${side} turn ended`),
  duck: (on) => void log.push(on ? 'duck' : 'unduck'),
};

beforeEach(() => {
  vi.useFakeTimers();
  log = [];
  gate = new TalkGate(io);
});
afterEach(() => vi.useRealTimers());

it('opens the held side, and closes it and ends the turn a tail after letting go', () => {
  gate.press('patient');
  gate.release('patient');
  expect(log).toEqual(['patient open', 'patient turn started', 'duck']);
  vi.advanceTimersByTime(TALK_TAIL_MS);
  expect(log).toEqual(['patient open', 'patient turn started', 'duck', 'patient closed', 'patient turn ended', 'unduck']);
});

it('ignores the other button while one is held', () => {
  gate.press('staff');
  expect(gate.press('patient')).toBe(false);
  expect(gate.holding).toBe('staff');
  expect(log).toEqual(['staff open', 'staff turn started', 'duck']);
});

it('a press again within the tail goes on with the same turn', () => {
  gate.press('staff');
  gate.release('staff');
  vi.advanceTimersByTime(TALK_TAIL_MS / 2);
  gate.press('staff');
  vi.advanceTimersByTime(TALK_TAIL_MS * 2);
  expect(log).toEqual(['staff open', 'staff turn started', 'duck', 'duck']);
  expect(gate.isOpen('staff')).toBe(true);
});

it("the other side pressing during a tail closes the first at once: the new speaker never reaches the old one's lane", () => {
  gate.press('staff');
  gate.release('staff');
  gate.press('patient');
  expect(log).toEqual(['staff open', 'staff turn started', 'duck', 'staff closed', 'staff turn ended', 'patient open', 'patient turn started', 'duck']);
  expect(gate.isOpen('staff')).toBe(false);
  vi.advanceTimersByTime(TALK_TAIL_MS * 2);
  expect(log.filter((l) => l.startsWith('staff'))).toEqual(['staff open', 'staff turn started', 'staff closed', 'staff turn ended']);
});

it('ending the session ends any open turn now', () => {
  gate.press('patient');
  gate.dispose();
  expect(log).toEqual(['patient open', 'patient turn started', 'duck', 'patient closed', 'patient turn ended', 'unduck']);
});
