/** The second pack: a different world on the same agents, held to the same checks as any publish. */
import { describe, expect, it } from 'vitest';
import { BUILT_IN, guardFor, validatePack } from '../src/index.ts';

const claims = BUILT_IN.claims!;

describe('the claims pack', () => {
  it('passes every check a publish makes, its eval references included', () => {
    expect(validatePack(claims, new Set())).toEqual([]);
  });

  it("its guard holds what matters to a claim and ignores the clinic's medications", () => {
    const g = guardFor(claims);
    const held = (en: string, es: string) => g.compare(g.extract(en, 'en'), g.extract(es, 'es')).found.filter((f) => f.blocking).map((f) => f.kind);
    expect(held('Your deductible is $500.', 'Su deducible es de 50 dólares.')).toEqual(['numbers']);
    expect(held('Your claim number is CL-731045.', 'Su número de reclamo es CL-731054.')).toContain('claim number');
    expect(held('The adjuster will call.', 'La prima va a llamar.')).toEqual(['policy term']);
    expect(g.critical(g.extract('Take warfarin.', 'en'))).toBe(false);
  });

  it('places calls in business hours, and asks the intake for a policy number', () => {
    expect(claims.outbound.policy).toBe('us-business-hours');
    expect(claims.brief?.fields.find((f) => f.key === 'policyNumber')?.required).toBe(true);
  });
});
