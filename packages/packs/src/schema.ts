import { fold, Guard, LANGS, LANGUAGES, type Lang, POLICY_IDS, type PolicyId } from '@desk/domain';
import { z } from 'zod';

export { LANGS, type Lang };
export const PHASES = ['intake', 'waiting'] as const;

const LangEnum = z.enum(LANGS as [Lang, ...Lang[]]);
/** One text per language the pack speaks (`languages`); publishing checks that none is missing. */
const perLang = z.partialRecord(LangEnum, z.string().min(1));
export type PerLang = Partial<Record<Lang, string>>;
const text = (max: number) => z.string().min(1).max(max);

/** A tool's action: one built into the code, or an HTTPS endpoint the pack names. */
const Handler = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('builtin'), name: z.string() }),
  z.object({
    kind: z.literal('webhook'),
    url: z.string().url(),
    /** The name of a stored secret (Packs tab, Secrets). Never the value: packs are readable. */
    secret: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/, 'the name of a stored secret, like claims-webhook'),
    /** hmac: sign each request with the secret. bearer: send it as an Authorization bearer token. */
    auth: z.enum(['hmac', 'bearer']).default('hmac'),
  }),
]);

/**
 * What the guard holds a translation to, beyond numbers: the glossary's terms (named `termLabel` in a
 * finding), the pack's units, and identifiers that must come through exactly.
 */
export const GuardSpec = z.object({
  termLabel: text(40),
  /** canonical unit -> its forms in every language, e.g. usd: ["dollars", "dolares", "$"]. */
  units: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,30}$/, 'a short lower-case name'), z.array(z.string().min(1).max(60)).min(1)),
  patterns: z
    .array(z.object({ name: text(40), regex: z.string().min(1).max(200), blocking: z.boolean() }))
    .max(10)
    .default([]),
});
export type GuardSpec = z.infer<typeof GuardSpec>;

/**
 * A detail a person needs at handoff, beyond the reason and free-text facts: a policy number, an
 * incident date. The intake is asked for each in request_person's `details`; a required one the caller
 * never gave becomes an open question rather than blocking the handoff.
 */
export const BriefField = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9]{0,30}$/, 'camelCase, like policyNumber'),
  label: text(60),
  /** Tells the model what to collect: the wording matters as much as a tool description. */
  description: z.string().min(10).max(300),
  required: z.boolean().default(false),
});
export type BriefField = z.infer<typeof BriefField>;

/** One eval sentence: what is said, in which language, into which, and a translation that is right. */
export const EvalCase = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,30}$/, 'short, like es01'),
  lang: LangEnum,
  to: LangEnum,
  text: text(400),
  translation: text(400),
});
export type EvalCase = z.infer<typeof EvalCase>;
/** Fewer than this is not an eval of a pack's world. */
export const MIN_EVAL_CASES = 8;

export const ToolSpec = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'snake_case'),
  /** Tells the model when to use it: the most common cause of a wrong tool choice is this text. */
  description: z.string().min(20, 'too short to tell the model when to use it').max(1000),
  /** JSON Schema of an object: the arguments the model must give. */
  parameters: z.object({ type: z.literal('object') }).passthrough(),
  phases: z.array(z.enum(PHASES)).min(1),
  effect: z.enum(['read', 'write', 'handoff']),
  timeoutMs: z.number().int().min(100).max(30_000).optional(),
  enabled: z.boolean().default(true),
  handler: Handler,
});
export type ToolSpec = z.infer<typeof ToolSpec>;

/**
 * A domain pack as data: everything that makes the desk a clinic rather than any other line of
 * business. Stored as versioned JSON, edited live, never compiled in. Templates use {label} and {why}.
 */
export const PackBody = z.object({
  name: text(80),
  /**
   * The languages this pack works in, from those the code supports (packages/domain/src/languages.ts):
   * the one its staff speak, and those it answers callers in. Absent in early versions (guard.ts).
   */
  languages: z.object({ staff: LangEnum, callers: z.array(LangEnum).min(1).max(8) }).optional(),
  voices: perLang,
  /** Canonical term: the forms it is spoken in. Prompted to speech-to-text; kept exactly in translation. */
  glossary: z.record(z.string(), z.union([z.array(z.string().min(1)).min(1), z.partialRecord(LangEnum, z.array(z.string().min(1)).min(1))])),
  /** Absent only in versions published before packs carried it: those get the clinic's (guard.ts). */
  guard: GuardSpec.optional(),
  interpretation: z.object({
    setting: text(500),
    caller: text(80),
    staff: text(80),
    callerUnsure: text(120),
    /** The translation prompt's rule for what must come through exactly. Absent in early versions (guard.ts). */
    keep: text(300).optional(),
  }),
  intake: z.object({
    instructions: text(8000),
    waiting: text(2000),
    bridging: perLang,
    greeting: z.array(z.object({ text: text(300), language: LangEnum })).min(1),
  }),
  outbound: z.object({
    preamble: text(4000),
    reasons: z.record(z.string(), text(500)),
    defaultReason: text(500),
    opening: perLang,
    voicemail: perLang,
    /** When this pack's calls may be placed (packages/domain/src/gate.ts). Absent: the federal rule. */
    policy: z.enum(POLICY_IDS as [PolicyId, ...PolicyId[]]).optional(),
  }),
  tools: z.array(ToolSpec),
  /**
   * Sentences this pack's calls will hear, each with a correct translation. Publishing checks every
   * reference against the pack's own guard; `pnpm eval:pack` translates each with the live models and
   * the pack is enabled only once all come through. Absent in early versions (guard.ts).
   */
  evals: z.array(EvalCase).max(100).optional(),
  /** What the brief carries besides reason, facts and open questions. */
  brief: z.object({ fields: z.array(BriefField).max(10).default([]) }).optional(),
});
export type PackBody = z.infer<typeof PackBody>;

/** A pack as the agents get it: pinned to one immutable version. */
export interface Pack {
  id: string;
  version: number;
  body: PackBody;
}

/**
 * What each built-in handler needs from the model: the pack's schema must supply these, with these
 * types, as required properties. A live edit can change a tool's wording; it cannot break its code.
 */
export const BUILTIN_CONTRACTS: Record<string, Record<string, 'string' | 'array'>> = {
  set_language: { language: 'string' },
  request_person: { reason: 'string', facts: 'array', openQuestions: 'array' },
  add_details: { facts: 'array' },
  schedule_callback: { phone: 'string', when: 'string' },
  end_call: {},
};

const placeholders = (b: PackBody): Array<[string, string, string[]]> => [
  ['outbound.preamble', b.outbound.preamble, ['label', 'why']],
  ...Object.entries(b.outbound.opening).map(([l, t]): [string, string, string[]] => [`outbound.opening.${l}`, t ?? '', ['label']]),
];

/** The pack's languages, staff first. Versions from before the field: English staff, English and Spanish callers. */
export function languagesOf(b: Pick<PackBody, 'languages'>): { staff: Lang; callers: Lang[]; all: Lang[] } {
  const l = b.languages ?? { staff: 'en' as Lang, callers: ['en', 'es'] as Lang[] };
  return { staff: l.staff, callers: l.callers, all: [...new Set([l.staff, ...l.callers])] };
}

/** A per-language text in `lang`, or the staff language's when the pack has none in it. */
export function inLang(b: Pick<PackBody, 'languages'>, texts: PerLang, lang: Lang): string {
  return texts[lang] ?? texts[languagesOf(b).staff] ?? Object.values(texts)[0] ?? '';
}

const PER_LANG: Array<[string, (b: PackBody) => PerLang]> = [
  ['voices', (b) => b.voices],
  ['intake.bridging', (b) => b.intake.bridging],
  ['outbound.opening', (b) => b.outbound.opening],
  ['outbound.voicemail', (b) => b.outbound.voicemail],
];

/** Local addresses a webhook may use over plain HTTP (development only). */
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Everything wrong with a pack, as messages a person can act on; empty means it may be published.
 * `allowedHosts`: the hosts webhook tools may call (WEBHOOK_ALLOWED_HOSTS).
 */
export function validatePack(input: unknown, allowedHosts: ReadonlySet<string>): string[] {
  const parsed = PackBody.safeParse(input);
  if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.join('.') || 'pack'}: ${i.message}`);
  const b = parsed.data;
  const issues: string[] = [];

  const langs = languagesOf(b);
  for (const [term, entry] of Object.entries(b.glossary)) {
    if (Array.isArray(entry)) continue; // any language: the form before forms had one
    for (const l of Object.keys(entry)) if (!langs.all.includes(l as Lang)) issues.push(`glossary.${term}: forms in ${l}, which the pack does not work in`);
    // A term with no form in a language would be "missing" from every correct translation into it.
    for (const l of langs.all) if (!entry[l]?.length) issues.push(`glossary.${term}: no form in ${l}; add how it is said (the same word, if it does not change)`);
  }
  for (const [where, get] of PER_LANG) {
    for (const l of langs.all) if (!get(b)[l]) issues.push(`${where}.${l}: missing; the pack works in ${langs.all.join(', ')}`);
  }
  for (const [i, g] of b.intake.greeting.entries()) {
    if (!langs.all.includes(g.language)) issues.push(`intake.greeting.${i}: ${g.language} is not one of the pack's languages (${langs.all.join(', ')})`);
  }
  for (const [where, value, allowed] of placeholders(b)) {
    const used = [...value.matchAll(/\{([a-z]+)\}/g)].map((m) => m[1]!);
    for (const u of used) if (!allowed.includes(u)) issues.push(`${where}: {${u}} is not a placeholder here (allowed: ${allowed.map((a) => `{${a}}`).join(', ')})`);
  }
  if (!b.outbound.preamble.includes('{label}')) issues.push('outbound.preamble: must name the person with {label}');
  if (!b.interpretation.keep) issues.push('interpretation.keep: say what translation must keep exactly (numbers, units, the terms of the pack)');
  if (!b.guard) issues.push('guard: say what the guard checks (termLabel, units, patterns)');
  else issues.push(...guardIssues(b.guard));
  issues.push(...evalIssues(b, langs.all));

  const keys = new Set<string>();
  for (const [i, f] of (b.brief?.fields ?? []).entries()) {
    if (keys.has(f.key)) issues.push(`brief.fields.${i} (${f.key}): duplicate key`);
    keys.add(f.key);
  }
  if (b.brief?.fields.length && !b.tools.some((t) => t.enabled !== false && t.handler.kind === 'builtin' && t.handler.name === 'request_person')) {
    issues.push('brief.fields: no enabled request_person tool, so these would never be collected');
  }

  const names = new Set<string>();
  for (const [i, t] of b.tools.entries()) {
    const at = `tools.${i} (${t.name})`;
    if (names.has(t.name)) issues.push(`${at}: duplicate name`);
    names.add(t.name);
    try {
      z.fromJSONSchema(t.parameters as never);
    } catch (err) {
      issues.push(`${at}.parameters: not a usable JSON Schema (${err instanceof Error ? err.message : String(err)})`);
    }
    if (t.handler.kind === 'builtin' && t.handler.name === 'set_language') {
      const offered = ((t.parameters.properties as Record<string, { enum?: string[] }> | undefined)?.language?.enum ?? []) as string[];
      const stray = offered.filter((l) => !langs.all.includes(l as Lang));
      if (stray.length) issues.push(`${at}.parameters: offers ${stray.join(', ')}, which the pack does not work in`);
    }
    if (t.handler.kind === 'builtin') {
      const contract = BUILTIN_CONTRACTS[t.handler.name];
      if (!contract) {
        issues.push(`${at}.handler: no built-in handler "${t.handler.name}" (known: ${Object.keys(BUILTIN_CONTRACTS).join(', ')})`);
        continue;
      }
      const props = (t.parameters.properties ?? {}) as Record<string, { type?: string }>;
      const required = new Set((t.parameters.required ?? []) as string[]);
      for (const [key, type] of Object.entries(contract)) {
        if (props[key]?.type !== type || !required.has(key)) issues.push(`${at}.parameters: the ${t.handler.name} handler needs a required ${type} "${key}"`);
      }
    } else {
      const url = new URL(t.handler.url);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL.has(url.hostname))) issues.push(`${at}.handler.url: must be https (plain http only for localhost)`);
      if (!allowedHosts.has(url.hostname)) issues.push(`${at}.handler.url: ${url.hostname} is not in WEBHOOK_ALLOWED_HOSTS`);
      if (url.username || url.password) issues.push(`${at}.handler.url: no credentials in the URL; store them as a secret`);
      if (t.handler.auth === 'bearer' && url.protocol !== 'https:' && !LOCAL.has(url.hostname)) issues.push(`${at}.handler: a bearer token only over https`);
    }
  }
  return issues;
}

/** Words that already mean something to the guard in some language: a unit cannot reuse one. */
const NUMBER_WORDS = new Set(Object.values(LANGUAGES).flatMap((l) => [...l.numbers.keys(), ...Object.keys(l.fused)]));

function guardIssues(g: GuardSpec): string[] {
  const issues: string[] = [];
  for (const [unit, forms] of Object.entries(g.units)) {
    for (const f of forms) if (NUMBER_WORDS.has(fold(f))) issues.push(`guard.units.${unit}: "${f}" is a number word; it would never be read as a unit`);
  }
  for (const [i, p] of g.patterns.entries()) {
    let re: RegExp;
    try {
      re = new RegExp(p.regex, 'u');
    } catch (err) {
      issues.push(`guard.patterns.${i} (${p.name}): not a valid regular expression (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (re.test('')) issues.push(`guard.patterns.${i} (${p.name}): matches an empty string, so it would match everywhere`);
    if (p.regex !== fold(p.regex)) issues.push(`guard.patterns.${i} (${p.name}): write it in lower case without accents; it is matched against folded text`);
  }
  return issues;
}

/**
 * The eval set, checked without any model: every reference translation must pass the pack's own guard.
 * A reference the guard holds back means the guard does not know the pack's world (a unit, a term or
 * an identifier missing) and would hold back correct translations on real calls.
 */
function evalIssues(b: PackBody, langs: Lang[]): string[] {
  const cases = b.evals ?? [];
  // A pack in one language translates nothing: there is nothing to evaluate.
  if (langs.length < 2 && !cases.length) return [];
  if (cases.length < MIN_EVAL_CASES) return [`evals: at least ${MIN_EVAL_CASES} sentences with their translations (has ${cases.length})`];
  const issues: string[] = [];
  const ids = new Set<string>();
  let guard: Guard | undefined;
  try {
    guard = b.guard ? new Guard({ terms: b.glossary, termLabel: b.guard.termLabel, units: b.guard.units, patterns: b.guard.patterns }) : undefined;
  } catch {
    // An invalid pattern is reported by guardIssues; the references are checked once it is fixed.
  }
  for (const [i, c] of cases.entries()) {
    const at = `evals.${i} (${c.id})`;
    if (ids.has(c.id)) issues.push(`${at}: duplicate id`);
    ids.add(c.id);
    if (!langs.includes(c.lang) || !langs.includes(c.to)) issues.push(`${at}: ${c.lang} to ${c.to}, but the pack works in ${langs.join(', ')}`);
    if (c.lang === c.to) issues.push(`${at}: translates ${c.lang} into itself`);
    if (!guard) continue;
    const r = guard.compare(guard.extract(c.text, c.lang), guard.extract(c.translation, c.to));
    if (r.blocking.length) issues.push(`${at}: the guard would hold back this correct translation (${r.blocking.join('; ')})`);
  }
  if (guard && !cases.some((c) => guard.critical(guard.extract(c.text, c.lang)))) issues.push('evals: no sentence has anything the guard checks, so the eval would test nothing');
  return issues;
}

/** The secrets a pack's tools refer to, so publishing can refuse one that does not exist. */
export function secretsUsed(body: PackBody): string[] {
  return [...new Set(body.tools.flatMap((t) => (t.handler.kind === 'webhook' ? [t.handler.secret] : [])))];
}

/** An environment variable on Node; undefined in a browser, which imports this package for its schema. */
export const envVar = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];

export function allowedWebhookHosts(env = envVar('WEBHOOK_ALLOWED_HOSTS')): Set<string> {
  return new Set((env ?? '').split(',').map((h: string) => h.trim().toLowerCase()).filter(Boolean));
}
