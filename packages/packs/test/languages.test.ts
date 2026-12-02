import { describe, expect, it } from 'vitest';
import { BUILT_IN, inLang, languagesOf, type PackBody, renderOpening, validatePack } from '../src/index.ts';

const clinic = BUILT_IN.clinic!;
const hosts = new Set<string>();
/**
 * The set_language tool as pack versions before 2026-12-02 had it (the intake now decides the language
 * in code). Those versions stay valid, so its check stays.
 */
const setLanguageTool = (langs: string[]): PackBody['tools'][number] => ({
  name: 'set_language',
  description: 'Switch the call to the language the caller is speaking.',
  parameters: { type: 'object', properties: { language: { type: 'string', enum: langs } }, required: ['language'], additionalProperties: false },
  phases: ['intake', 'waiting'],
  effect: 'write',
  enabled: true,
  handler: { kind: 'builtin', name: 'set_language' },
});

describe("a pack's languages", () => {
  it('the clinic: English staff, English and Spanish callers', () => {
    expect(languagesOf(clinic)).toEqual({ staff: 'en', callers: ['en', 'es'], all: ['en', 'es'] });
  });

  it('a version from before the field works as the clinic always did', () => {
    const { languages: _l, ...old } = clinic;
    expect(languagesOf(old as PackBody).all).toEqual(['en', 'es']);
  });

  it('a Spanish-only pack needs no English lines for callers, but its staff language still needs a voice', () => {
    const b = structuredClone(clinic);
    b.languages = { staff: 'es', callers: ['es'] };
    delete b.voices.en;
    delete b.intake.bridging.en;
    delete b.outbound.opening.en;
    delete b.outbound.voicemail.en;
    b.intake.greeting = b.intake.greeting.filter((g) => g.language === 'es');
    delete b.evals; // one language: nothing is translated, so nothing to evaluate
    for (const e of Object.values(b.glossary)) if (!Array.isArray(e)) delete e.en;
    expect(validatePack(b, hosts)).toEqual([]);
    b.tools.push(setLanguageTool(['es'])); // an older version's tool, offering only Spanish
    expect(validatePack(b, hosts)).toEqual([]);
    expect(renderOpening(b, 'en', 'Ana')).toBe(renderOpening(b, 'es', 'Ana')); // nothing in English: the staff's line
  });

  it('every language the pack works in must have its voice and lines', () => {
    const b = structuredClone(clinic);
    delete b.outbound.voicemail.es;
    expect(validatePack(b, hosts)).toContain('outbound.voicemail.es: missing; the pack works in en, es');
  });

  it('a greeting or a set_language choice in a language the pack does not serve is refused', () => {
    const b = structuredClone(clinic);
    b.languages = { staff: 'en', callers: ['en'] };
    b.tools.push(setLanguageTool(['en', 'es']));
    const issues = validatePack(b, hosts).join('\n');
    expect(issues).toMatch(/intake.greeting.1: es is not one of the pack's languages/);
    expect(issues).toMatch(/set_language\)\.parameters: offers es, which the pack does not work in/);
  });

  it('inLang falls back to the staff language', () => {
    const b = { languages: { staff: 'en' as const, callers: ['en' as const, 'es' as const] } };
    expect(inLang(b, { en: 'Hello' }, 'es')).toBe('Hello');
  });
});
