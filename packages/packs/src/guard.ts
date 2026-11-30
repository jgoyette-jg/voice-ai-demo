import { type Guard, guardOf, type GuardRules } from '@desk/domain';
import seed from '../seed/clinic.json' with { type: 'json' };
import { type EvalCase, type GuardSpec, languagesOf, type PackBody } from './schema.ts';

/**
 * Versions published before packs carried a guard were all the clinic's, and the guard then read the
 * clinic's units from code. Those versions keep exactly that.
 */
const BEFORE_PACKS_CARRIED_IT = seed.guard as GuardSpec;

const rules = new WeakMap<PackBody, GuardRules>();

/** The guard's rules for a pack: its glossary plus its guard section. */
export function guardRules(body: PackBody): GuardRules {
  let r = rules.get(body);
  if (!r) {
    const g = body.guard ?? BEFORE_PACKS_CARRIED_IT;
    r = { terms: body.glossary, termLabel: g.termLabel, units: g.units, patterns: g.patterns ?? [] };
    rules.set(body, r);
  }
  return r;
}

/** The guard for a pack version, built once. */
export const guardFor = (body: PackBody): Guard => guardOf(guardRules(body));

/** A pack's eval sentences; versions from before the field get the clinic's. */
export const evalsOf = (body: PackBody): EvalCase[] => body.evals ?? (seed.evals as EvalCase[]);

/** What the translation prompt says must be kept exactly; versions from before the field get the clinic's. */
export const keepRule = (body: PackBody): string => body.interpretation.keep ?? seed.interpretation.keep;

/**
 * A version as it runs today, with the fields added since it was written filled in from the rules above.
 * The editor starts a draft from this, so publishing an old version's edit keeps its behavior.
 */
export function withCurrentFields(body: PackBody): PackBody {
  const { staff, callers, all } = languagesOf(body);
  // A term written as one list counted in any language: the editor shows it per language, each with
  // every form, which behaves the same; a person then removes the forms that belong to one language.
  const glossary = Object.fromEntries(
    Object.entries(body.glossary).map(([t, e]) => [t, Array.isArray(e) ? Object.fromEntries(all.map((l) => [l, [...e]])) : e]),
  );
  return { ...body, glossary, evals: evalsOf(body), languages: { staff, callers }, guard: body.guard ?? BEFORE_PACKS_CARRIED_IT, interpretation: { ...body.interpretation, keep: keepRule(body) } };
}
