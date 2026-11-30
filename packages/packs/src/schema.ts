import { fold, LANGS, LANGUAGES, type Lang, POLICY_IDS, type PolicyId } from '@desk/domain';
import { z } from 'zod';

export { LANGS, type Lang };
export const PHASES = ['intake', 'waiting'] as const;

const perLang = z.object({ en: z.string().min(1), es: z.string().min(1) });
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
  voices: perLang,
  /** Canonical term: the forms it is spoken in. Prompted to speech-to-text; kept exactly in translation. */
  glossary: z.record(z.string(), z.array(z.string().min(1)).min(1)),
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
    greeting: z.array(z.object({ text: text(300), language: z.enum(LANGS as [Lang, ...Lang[]]) })).min(1),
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

const PLACEHOLDERS: Array<[string, (b: PackBody) => string, string[]]> = [
  ['outbound.preamble', (b) => b.outbound.preamble, ['label', 'why']],
  ['outbound.opening.en', (b) => b.outbound.opening.en, ['label']],
  ['outbound.opening.es', (b) => b.outbound.opening.es, ['label']],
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

  for (const [where, get, allowed] of PLACEHOLDERS) {
    const used = [...get(b).matchAll(/\{([a-z]+)\}/g)].map((m) => m[1]!);
    for (const u of used) if (!allowed.includes(u)) issues.push(`${where}: {${u}} is not a placeholder here (allowed: ${allowed.map((a) => `{${a}}`).join(', ')})`);
  }
  if (!b.outbound.preamble.includes('{label}')) issues.push('outbound.preamble: must name the person with {label}');
  if (!b.interpretation.keep) issues.push('interpretation.keep: say what translation must keep exactly (numbers, units, the terms of the pack)');
  if (!b.guard) issues.push('guard: say what the guard checks (termLabel, units, patterns)');
  else issues.push(...guardIssues(b.guard));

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
