/**
 * Packs became data without changing what the agents say: every string and tool schema rendered from
 * the built-in clinic pack matches what the compiled-in code produced before (captured as a fixture).
 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { renderClinic } from '../../../apps/intake/test/captureClinic.ts';
import { builtIn, BUILT_IN, validatePack } from '../src/index.ts';

const before = JSON.parse(readFileSync(new URL('../../../apps/intake/test/fixtures/clinic-strings.json', import.meta.url), 'utf8'));

it('renders every clinic string and tool schema exactly as before packs became data', () => {
  const now = renderClinic();
  for (const key of Object.keys(before)) expect(now[key as keyof typeof now], key).toEqual(before[key]);
});

it('the built-in clinic is a valid pack, available as version 0 when the API never answers', () => {
  expect(validatePack(BUILT_IN.clinic, new Set())).toEqual([]);
  expect(builtIn('clinic')).toMatchObject({ id: 'clinic', version: 0 });
  expect(builtIn('nope')).toBeUndefined();
});
