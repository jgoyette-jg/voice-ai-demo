import { expect, it } from 'vitest';
import { Floor } from '../src/floor.ts';

const settle = () => new Promise((r) => setTimeout(r, 0));
function setup() {
  const floor = new Floor<'staff' | 'patient'>();
  const abort = new AbortController();
  const got: string[] = [];
  const give: Record<string, () => void> = {};
  const take = (name: string, signal = abort.signal) => void floor.take(signal).then((g) => (got.push(name), (give[name] = g)));
  return { floor, got, give, take };
}

it('a translation waits while a button is held, and starts when it is let go', async () => {
  const { floor, got, take } = setup();
  floor.start('patient');
  take('a');
  await settle();
  expect(got).toEqual([]);
  floor.end('patient');
  await settle();
  expect(got).toEqual(['a']);
});

it('two translations never play at once, and keep their order', async () => {
  const { floor, got, give, take } = setup();
  floor.start('staff');
  take('a');
  take('b');
  floor.end('staff');
  await settle();
  expect(got).toEqual(['a']);
  floor.start('patient'); // pressed while a plays: a goes on, and b waits for the release too
  give.a!();
  await settle();
  expect(got).toEqual(['a']);
  floor.end('patient');
  await settle();
  expect(got).toEqual(['a', 'b']);
});

it('a lane stopped while waiting gives up its place and holds nothing', async () => {
  const { floor, got, give, take } = setup();
  const gone = new AbortController();
  floor.start('staff');
  take('a', gone.signal);
  take('b');
  gone.abort();
  floor.end('staff');
  await settle();
  expect(got).toEqual(['a', 'b']);
  take('c');
  give.a!(); // never had the floor: giving it back frees nothing
  await settle();
  expect(got).toEqual(['a', 'b']);
});
