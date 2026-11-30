import { describe, expect, it } from 'vitest';
import { BUILT_IN, guardFor, keepRule, type PackBody, validatePack, withCurrentFields } from '../src/index.ts';

const clinic = BUILT_IN.clinic!;
const hosts = new Set<string>();
const withGuard = (guard: unknown): unknown => ({ ...clinic, guard });

describe('the guard comes from the pack', () => {
  it("the clinic's guard holds a changed dose and names the medication", () => {
    const g = guardFor(clinic);
    const r = g.compare(g.extract('Take 5 mg of warfarin.', 'en'), g.extract('Tome 5 mg de metformina.', 'es'));
    expect(r.found.map((f) => f.kind)).toEqual(['medication']);
  });

  it('a version from before packs carried a guard runs with the clinic rules it always had', () => {
    const { guard: _g, ...old } = clinic;
    const legacy = { ...old, interpretation: { ...clinic.interpretation, keep: undefined } } as PackBody;
    const g = guardFor(legacy);
    expect(g.rules.units.mg).toEqual(clinic.guard!.units.mg);
    expect(keepRule(legacy)).toBe(clinic.interpretation.keep);
    expect(withCurrentFields(legacy).guard).toEqual(clinic.guard);
  });
});

describe('publishing checks the guard section', () => {
  it('the built-in clinic passes', () => expect(validatePack(clinic, hosts)).toEqual([]));

  it("an eval reference the pack's own guard would hold back is refused: a term known in only one language", () => {
    const b = structuredClone(clinic);
    // Without "metformina", the Spanish sentence names no medication and the English one does.
    b.glossary.metformin = ['metformin'];
    expect(validatePack(b, hosts).join('\n')).toMatch(/evals.0 \(es01\): the guard would hold back this correct translation/);
  });

  it('a pack in two languages needs an eval set', () => {
    const b = structuredClone(clinic);
    b.evals = b.evals!.slice(0, 3);
    expect(validatePack(b, hosts)).toContain('evals: at least 8 sentences with their translations (has 3)');
  });

  it('a pack must say what its guard checks', () => {
    const { guard: _g, ...rest } = clinic;
    expect(validatePack(rest, hosts)).toContain('guard: say what the guard checks (termLabel, units, patterns)');
  });

  it('refuses a unit that is a number word, and patterns that cannot work', () => {
    const issues = validatePack(
      withGuard({
        termLabel: 'policy term',
        units: { times: ['once'] },
        patterns: [
          { name: 'broken', regex: '(', blocking: true },
          { name: 'everything', regex: 'x*', blocking: true },
          { name: 'upper', regex: 'CL\d{6}', blocking: true },
        ],
      }),
      hosts,
    );
    expect(issues.join('\n')).toMatch(/"once" is a number word/);
    expect(issues.join('\n')).toMatch(/broken\): not a valid regular expression/);
    expect(issues.join('\n')).toMatch(/everything\): matches an empty string/);
    expect(issues.join('\n')).toMatch(/upper\): write it in lower case/);
  });
});

describe('glossary forms have a language', () => {
  const g = guardFor(clinic);
  const check = (en: string, es: string) => g.compare(g.extract(en, 'en'), g.extract(es, 'es'));

  it('an English drug name left in a Spanish sentence is a missing term (found by the MQM judge)', () => {
    const r = check('Stop the metformin two days before the procedure.', 'Suspenda el metformin dos días antes del procedimiento.');
    expect(r.found).toEqual([{ kind: 'medication', heard: ['metformin'], translated: [], blocking: true }]);
  });

  it('the same word in both languages is listed in both, and passes', () => {
    expect(check('Take lisinopril.', 'Tome lisinopril.').blocking).toEqual([]);
  });

  it('every pack language needs a form of each term', () => {
    const b = structuredClone(clinic);
    b.glossary.warfarin = { en: ['warfarin'] };
    expect(validatePack(b, hosts)).toContain('glossary.warfarin: no form in es; add how it is said (the same word, if it does not change)');
  });

  it('an old any-language list still counts in every language, and opens in the editor per language', () => {
    const old = { ...clinic, glossary: { metformin: ['metformin', 'metformina'] } } as PackBody;
    const legacy = guardFor(old);
    expect(legacy.compare(legacy.extract('Stop the metformin.', 'en'), legacy.extract('Suspenda el metformin.', 'es')).blocking).toEqual([]);
    expect(withCurrentFields(old).glossary.metformin).toEqual({ en: ['metformin', 'metformina'], es: ['metformin', 'metformina'] });
  });
});

