/**
 * Moving the clinic into a pack changed no behavior: every string the agents produce, rendered through
 * the code as it is now, matches what the code produced before the move (captured as a fixture).
 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { renderClinic } from '../../../apps/intake/test/captureClinic.ts';
import { activePack, clinic } from '../src/index.ts';

const before = JSON.parse(readFileSync(new URL('../../../apps/intake/test/fixtures/clinic-strings.json', import.meta.url), 'utf8'));

it('renders every clinic string exactly as before the move', () => {
  const now = renderClinic();
  for (const key of Object.keys(before)) expect(now[key as keyof typeof now], key).toEqual(before[key]);
});

it('the clinic is the default pack, and an unknown pack is refused', () => {
  expect(activePack()).toBe(clinic);
  process.env.DESK_PACK = 'nope';
  try {
    expect(() => activePack()).toThrow(/no such pack/);
  } finally {
    delete process.env.DESK_PACK;
  }
});
