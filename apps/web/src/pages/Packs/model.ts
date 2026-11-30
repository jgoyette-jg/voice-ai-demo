/**
 * Pure helpers for the Packs area: limits, section and issue mapping, safety-rule detection, webhook
 * hosts, template leftovers, and the field-level diff that review and compare show.
 */
import { type Lang, languageName, LANGS } from '@desk/domain';
import { BUILT_IN, BUILTIN_CONTRACTS, languagesOf, PackBody as PackBodySchema, secretsUsed } from '@desk/packs';
import type { PackSection } from '../../lib/routes.ts';
import type { PackBody, ToolSpec } from '../../lib/types.ts';

/** Schema limits (packages/packs/src/schema.ts). */
export const LIMITS = {
  name: 80,
  instructions: 8000,
  waiting: 2000,
  greetingPart: 300,
  setting: 500,
  role: 80,
  callerUnsure: 120,
  preamble: 4000,
  reason: 500,
  description: 1000,
  note: 200,
} as const;

/** Every language the code supports (packages/domain/src/languages.ts); a pack works in some of them. */
export const LANG_OPTIONS = LANGS.map((l) => ({ value: l, label: `${languageName(l)} (${l.toUpperCase()})` }));
export type { Lang };
/** A term's forms as one line for a diff: per language, or the old any-language list. */
const glossaryWords = (b: PackBody, k: string): string | undefined => {
  const e = b.glossary[k];
  if (!e) return undefined;
  return Array.isArray(e) ? e.join(', ') : packLangs(b).map((l) => `${l}: ${(e[l] ?? []).join(', ')}`).join('; ');
};
/** Every language either version works in, for comparing them. */
export const bothLangsOf = (a: PackBody, b: PackBody): Lang[] => [...new Set([...packLangs(a), ...packLangs(b)])];
/** The pack's languages, staff first. */
export const packLangs = (b: PackBody): Lang[] => languagesOf(b).all;
export const langName = (l: Lang): string => languageName(l);

export const SECTION_LABELS: Record<PackSection, string> = {
  identity: 'Identity',
  intake: 'Intake',
  interpretation: 'Interpretation',
  glossary: 'Glossary',
  outbound: 'Outbound',
  advanced: 'Advanced (JSON)',
};

export const EFFECT_WORDS: Record<ToolSpec['effect'], string> = { read: 'Reads', write: 'Changes', handoff: 'Hands off' };
export const PHASE_WORDS: Record<ToolSpec['phases'][number], string> = { intake: 'Intake', waiting: 'Waiting' };

/** Tools whose loss changes what the caller can get: disabling them asks first. */
export const GUARDED_TOOLS: Record<string, string> = {
  request_person: 'Callers can no longer ask the AI for a person. Nobody will be offered to the desk from this pack.',
  end_call: 'The AI can no longer end a call. Calls stay open until the caller hangs up.',
};

export const toolEnabled = (t: Pick<ToolSpec, 'enabled'> | { enabled?: boolean }) => t.enabled !== false;

/** Which page or section a validate issue path belongs to. */
export function sectionOfPath(path: string): PackSection | 'tools' | null {
  const head = path.split('.')[0] ?? '';
  if (head === 'name' || head === 'voices' || head === 'languages') return 'identity';
  if (head === 'intake') return 'intake';
  if (head === 'interpretation') return 'interpretation';
  if (head === 'glossary' || head === 'guard') return 'glossary';
  if (head === 'outbound') return 'outbound';
  if (head === 'tools') return 'tools';
  return null;
}

/** 'secret "claims-hook" does not exist: …' → 'claims-hook'. */
export function missingSecretOf(issue: string): string | null {
  const m = /^secret "([^"]+)" does not exist/.exec(issue);
  return m ? m[1]! : null;
}

/** The index of the tool an issue path names ('tools.3.handler.url' → 3). */
export function toolIndexOfPath(path: string): number | null {
  const m = /^tools\.(\d+)/.exec(path);
  return m ? Number(m[1]) : null;
}

/** True when the body does not even have the pack's shape (zod failed), so later checks did not run. */
export function shapeIssues(body: unknown): string[] {
  const r = PackBodySchema.safeParse(body);
  if (r.success) return [];
  return r.error.issues.map((i) => `${i.path.join('.') || 'pack'}: ${i.message}`);
}

/** Issue codes that mean the JSON is not the pack's structure (the forms cannot show it). */
const STRUCTURAL = new Set(['invalid_type', 'invalid_union', 'unrecognized_keys', 'invalid_key', 'invalid_value', 'invalid_element']);
export function structuralIssues(body: unknown): string[] {
  const r = PackBodySchema.safeParse(body);
  if (r.success) return [];
  return r.error.issues.filter((i) => STRUCTURAL.has(i.code)).map((i) => `${i.path.join('.') || 'pack'}: ${i.message}`);
}

// ---- Placeholders and previews ----

export const SAMPLE_LABEL = 'Marisol Ortega';

/** Splits a rendered template into plain text and leftover {brace} spans (spoken literally). */
export function leftoverSpans(text: string): Array<{ text: string; leftover: boolean }> {
  const out: Array<{ text: string; leftover: boolean }> = [];
  let last = 0;
  for (const m of text.matchAll(/\{[^{}\s]*\}/g)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index), leftover: false });
    out.push({ text: m[0], leftover: true });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), leftover: false });
  return out;
}
export const hasLeftover = (text: string) => /\{[^{}\s]*\}/.test(text);

/** Words that would tell a stranger why the clinic called. Voicemail plays to anyone. */
const SENSITIVE = /\b(appointment|results?|lab|labs|test|medication|medicine|prescription|diagnosis|dose|cita|resultados?|análisis|laboratorio|medicamentos?|receta|diagnóstico|dosis)\b/i;
export function voicemailWarnings(text: string): string[] {
  const w: string[] = [];
  if (/\{[^{}\s]*\}/.test(text)) w.push('Voicemail fills no placeholders: anything in braces is spoken literally, and a name must never be left on a voicemail.');
  const s = SENSITIVE.exec(text);
  if (s) w.push(`Mentions "${s[0]}": a voicemail plays to anyone who hears it, so it should not say why the clinic called.`);
  return w;
}

// ---- Safety rules ----

const norm = (l: string) => l.trim().replace(/^[-*•]\s*/, '').replace(/\s+/g, ' ').toLowerCase();
const builtinRuleLines = (() => {
  const b = BUILT_IN.clinic;
  const all = b ? `${b.intake.instructions}\n${b.intake.waiting}\n${b.outbound.preamble}` : '';
  return new Set(all.split('\n').filter((l) => /\b(never|do not|until they confirm|only)\b/i.test(l)).map(norm));
})();

/** A line is a safety rule when it is one of the built-in rules, or forbids something ('Never …', 'Do not …'). */
export function isSafetyRule(line: string): boolean {
  const n = norm(line);
  if (!n) return false;
  return builtinRuleLines.has(n) || /^(never|do not|don't|until they confirm)\b/.test(n) || /\bnever\b/.test(n);
}

export function safetyLines(text: string): string[] {
  return text.split('\n').filter((l) => isSafetyRule(l)).map((l) => l.trim());
}

/** Tool names that instructions mention but the pack disables or lacks. */
export function toolMentions(text: string, tools: ToolSpec[]): Array<{ name: string; problem: 'disabled' | 'missing' }> {
  const known = new Map(tools.map((t) => [t.name, t]));
  const names = new Set([...Object.keys(BUILTIN_CONTRACTS), ...tools.map((t) => t.name)]);
  const out: Array<{ name: string; problem: 'disabled' | 'missing' }> = [];
  for (const n of names) {
    if (!new RegExp(`\\b${n}\\b`).test(text)) continue;
    const t = known.get(n);
    if (!t) out.push({ name: n, problem: 'missing' });
    else if (!toolEnabled(t)) out.push({ name: n, problem: 'disabled' });
  }
  return out;
}

// ---- Webhooks ----

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
export function isDevUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && LOCAL.has(u.hostname);
  } catch {
    return false;
  }
}

/** Hosts that receive what callers say: enabled webhook tools only. */
export function recipientHosts(body: PackBody): string[] {
  const hosts = new Set<string>();
  for (const t of body.tools ?? []) if (t.handler.kind === 'webhook' && toolEnabled(t)) {
    const h = hostOf(t.handler.url);
    if (h) hosts.add(h);
  }
  return [...hosts].sort();
}

export function allSecretsUsed(body: PackBody): string[] {
  try {
    return secretsUsed(body).filter((s): s is string => typeof s === 'string' && s.length > 0);
  } catch {
    return [];
  }
}

// ---- Diff ----

export type DiffSeg = { kind: 'same' | 'add' | 'del'; text: string };

/** Word-level diff (LCS over words and whitespace). Falls back to lines for very long texts. */
export function wordDiff(a: string, b: string): DiffSeg[] {
  if (a === b) return [{ kind: 'same', text: a }];
  let x = a.split(/(\s+)/).filter(Boolean);
  let y = b.split(/(\s+)/).filter(Boolean);
  if (x.length * y.length > 4_000_000) {
    x = a.split(/(\n)/);
    y = b.split(/(\n)/);
  }
  const n = x.length;
  const m = y.length;
  const w = m + 1;
  const t = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
  const out: DiffSeg[] = [];
  const push = (kind: DiffSeg['kind'], text: string) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      push('same', x[i]!);
      i++;
      j++;
    } else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) push('del', x[i++]!);
    else push('add', y[j++]!);
  }
  while (i < n) push('del', x[i++]!);
  while (j < m) push('add', y[j++]!);
  return out;
}

export type ChangeGroup = 'caller' | 'ai' | 'identity' | 'glossary' | 'tools';
export const GROUP_LABELS: Record<ChangeGroup, string> = {
  caller: 'What callers hear',
  ai: 'Instructions to the AI (not spoken)',
  identity: 'Identity and voices',
  glossary: 'Glossary',
  tools: 'Tools',
};

export interface FieldChange {
  key: string;
  group: ChangeGroup;
  label: string;
  /** Where to fix it: an editor section, or a tool. */
  section: PackSection | 'tools';
  tool?: string;
  before: string | null;
  after: string | null;
  /** Long text: show an inline word diff instead of the Removed / Added pair. */
  long?: boolean;
}

const langWord = (l: string) => l.toUpperCase();

function text(changes: FieldChange[], c: Omit<FieldChange, 'before' | 'after'>, before: string | undefined | null, after: string | undefined | null) {
  const b = before ?? null;
  const a = after ?? null;
  if (b === a) return;
  changes.push({ ...c, before: b, after: a, long: (b?.length ?? 0) > 300 || (a?.length ?? 0) > 300 });
}

export function describeTool(t: ToolSpec): string {
  const parts = [t.handler.kind === 'webhook' ? 'webhook' : 'built-in', t.phases.map((p) => PHASE_WORDS[p]).join(' + '), EFFECT_WORDS[t.effect]];
  if (t.handler.kind === 'webhook') parts.push(t.handler.auth === 'bearer' ? 'Bearer' : 'HMAC', t.handler.secret ? `secret ${t.handler.secret}` : 'no secret named', `host ${hostOf(t.handler.url) ?? t.handler.url}`);
  if (!toolEnabled(t)) parts.push('disabled');
  return parts.join(', ');
}

/** Every field that differs between two pack bodies, caller-facing strings first. */
export function diffPacks(from: PackBody, to: PackBody): FieldChange[] {
  const bothLangs = bothLangsOf(from, to);
  const c: FieldChange[] = [];
  // What callers hear.
  const ga = from.intake.greeting;
  const gb = to.intake.greeting;
  for (let i = 0; i < Math.max(ga.length, gb.length); i++) {
    const a = ga[i];
    const b = gb[i];
    const label = `Greeting part ${i + 1}`;
    text(c, { key: `greeting.${i}`, group: 'caller', label: `${label}${b ? ` (${langWord(b.language)})` : a ? ` (${langWord(a.language)})` : ''}`, section: 'intake' }, a ? (a.language !== b?.language && b ? `[${langWord(a.language)}] ${a.text}` : a.text) : null, b ? (a && a.language !== b.language ? `[${langWord(b.language)}] ${b.text}` : b.text) : null);
  }
  for (const l of bothLangs) text(c, { key: `bridging.${l}`, group: 'caller', label: `Bridging line (${langWord(l)})`, section: 'intake' }, from.intake.bridging[l], to.intake.bridging[l]);
  for (const l of bothLangs) text(c, { key: `opening.${l}`, group: 'caller', label: `Outbound opening (${langWord(l)})`, section: 'outbound' }, from.outbound.opening[l], to.outbound.opening[l]);
  for (const l of bothLangs) text(c, { key: `voicemail.${l}`, group: 'caller', label: `Voicemail (${langWord(l)})`, section: 'outbound' }, from.outbound.voicemail[l], to.outbound.voicemail[l]);
  // Instructions.
  text(c, { key: 'instructions', group: 'ai', label: 'Intake instructions', section: 'intake' }, from.intake.instructions, to.intake.instructions);
  text(c, { key: 'waiting', group: 'ai', label: 'While waiting for a person', section: 'intake' }, from.intake.waiting, to.intake.waiting);
  text(c, { key: 'preamble', group: 'ai', label: 'Outbound preamble', section: 'outbound' }, from.outbound.preamble, to.outbound.preamble);
  text(c, { key: 'defaultReason', group: 'ai', label: 'Default reason', section: 'outbound' }, from.outbound.defaultReason, to.outbound.defaultReason);
  for (const k of [...new Set([...Object.keys(from.outbound.reasons), ...Object.keys(to.outbound.reasons)])].sort())
    text(c, { key: `reason.${k}`, group: 'ai', label: `Reason ${k}`, section: 'outbound' }, from.outbound.reasons[k], to.outbound.reasons[k]);
  const roles = [
    ['setting', 'Interpretation setting'],
    ['caller', 'Caller role'],
    ['staff', 'Staff role'],
    ['callerUnsure', 'Caller role when unsure'],
  ] as const;
  for (const [k, label] of roles) text(c, { key: `interp.${k}`, group: 'ai', label, section: 'interpretation' }, from.interpretation[k], to.interpretation[k]);
  // Identity.
  text(c, { key: 'name', group: 'identity', label: 'Name', section: 'identity' }, from.name, to.name);
  for (const l of bothLangs) text(c, { key: `voice.${l}`, group: 'identity', label: `Voice (${langWord(l)})`, section: 'identity' }, from.voices[l], to.voices[l]);
  // Glossary.
  for (const k of [...new Set([...Object.keys(from.glossary), ...Object.keys(to.glossary)])].sort())
    text(c, { key: `glossary.${k}`, group: 'glossary', label: `Term ${k}`, section: 'glossary' }, glossaryWords(from, k), glossaryWords(to, k));
  // Tools.
  const ta = new Map(from.tools.map((t) => [t.name, t]));
  const tb = new Map(to.tools.map((t) => [t.name, t]));
  for (const name of [...new Set([...ta.keys(), ...tb.keys()])]) {
    const a = ta.get(name);
    const b = tb.get(name);
    const base = { group: 'tools' as const, section: 'tools' as const, tool: name };
    if (!a || !b) {
      text(c, { ...base, key: `tool.${name}`, label: `Tool ${name}` }, a ? describeTool(a) : null, b ? describeTool(b) : null);
      continue;
    }
    if (toolEnabled(a) !== toolEnabled(b)) text(c, { ...base, key: `tool.${name}.enabled`, label: `Tool ${name}` }, toolEnabled(a) ? 'enabled' : 'disabled', toolEnabled(b) ? 'enabled' : 'disabled');
    text(c, { ...base, key: `tool.${name}.description`, label: `Tool ${name}: description` }, a.description, b.description);
    text(c, { ...base, key: `tool.${name}.phases`, label: `Tool ${name}: phases` }, a.phases.map((p) => PHASE_WORDS[p]).join(' + '), b.phases.map((p) => PHASE_WORDS[p]).join(' + '));
    text(c, { ...base, key: `tool.${name}.effect`, label: `Tool ${name}: effect` }, EFFECT_WORDS[a.effect], EFFECT_WORDS[b.effect]);
    text(c, { ...base, key: `tool.${name}.timeout`, label: `Tool ${name}: timeout` }, a.timeoutMs ? `${a.timeoutMs} ms` : 'default', b.timeoutMs ? `${b.timeoutMs} ms` : 'default');
    text(c, { ...base, key: `tool.${name}.handler`, label: `Tool ${name}: handler` }, handlerWords(a), handlerWords(b));
    text(c, { ...base, key: `tool.${name}.parameters`, label: `Tool ${name}: parameters` }, JSON.stringify(a.parameters), JSON.stringify(b.parameters));
  }
  return c;
}

function handlerWords(t: ToolSpec): string {
  if (t.handler.kind === 'builtin') return `built-in ${t.handler.name}`;
  return `${t.handler.url} · ${t.handler.auth === 'bearer' ? 'Bearer' : 'HMAC'} · ${t.handler.secret ? `secret ${t.handler.secret}` : 'no secret named'}`;
}

export interface Callouts {
  safetyRemoved: Array<{ where: string; line: string }>;
  guardedOff: Array<{ name: string; consequence: string }>;
  newHosts: string[];
  voicemailChanged: boolean;
  preambleChanged: boolean;
  secretsUsed: string[];
}

export function callouts(from: PackBody, to: PackBody): Callouts {
  const safetyRemoved: Callouts['safetyRemoved'] = [];
  const pairs = [
    ['Intake instructions', from.intake.instructions, to.intake.instructions],
    ['While waiting', from.intake.waiting, to.intake.waiting],
    ['Outbound preamble', from.outbound.preamble, to.outbound.preamble],
  ] as const;
  for (const [where, a, b] of pairs) {
    const kept = new Set(b.split('\n').map(norm));
    for (const line of safetyLines(a)) if (!kept.has(norm(line))) safetyRemoved.push({ where, line });
  }
  const guardedOff: Callouts['guardedOff'] = [];
  for (const [name, consequence] of Object.entries(GUARDED_TOOLS)) {
    const a = from.tools.find((t) => t.name === name);
    const b = to.tools.find((t) => t.name === name);
    if (a && toolEnabled(a) && (!b || !toolEnabled(b))) guardedOff.push({ name, consequence });
  }
  const before = new Set(recipientHosts(from));
  return {
    safetyRemoved,
    guardedOff,
    newHosts: recipientHosts(to).filter((h) => !before.has(h)),
    voicemailChanged: bothLangsOf(from, to).some((l) => from.outbound.voicemail[l] !== to.outbound.voicemail[l]),
    preambleChanged: from.outbound.preamble !== to.outbound.preamble,
    secretsUsed: allSecretsUsed(to),
  };
}

export const sameBody = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
