/**
 * May we place this call, now? Pure: no clock, no I/O, so every rule is testable at any instant.
 *
 * Order matters: the allowlist first (this is a demo: it may only ever ring numbers we own), then the
 * person's own wishes (do-not-call, consent), then the clock. A refusal for who someone is is final;
 * a refusal for the time of day is a deferral to the next opening.
 *
 * Not legal advice. The window is the federal one (8:00 to 21:00 in the callee's local time) plus a
 * few stricter state rules as examples; a real deployment takes its rules from a compliance source.
 */

export interface Contact {
  phone: string;
  consent: boolean;
  doNotCall: boolean;
  /** Two-letter US state, for the callee's time zone. Null: guessed from the area code, if we can. */
  usState: string | null;
}

export type GateResult =
  | { ok: true; zones: string[] }
  | { ok: false; final: true; reason: string }
  | { ok: false; final: false; reason: string; notBefore: Date };

/** Every zone a state spans. A call must fit the window in all of them: we cannot tell which one. */
export const STATE_ZONES: Record<string, string[]> = {
  AL: ['America/Chicago'], AK: ['America/Anchorage', 'America/Adak'], AZ: ['America/Phoenix'],
  AR: ['America/Chicago'], CA: ['America/Los_Angeles'], CO: ['America/Denver'], CT: ['America/New_York'],
  DE: ['America/New_York'], DC: ['America/New_York'], FL: ['America/New_York', 'America/Chicago'],
  GA: ['America/New_York'], HI: ['Pacific/Honolulu'], ID: ['America/Boise', 'America/Los_Angeles'],
  IL: ['America/Chicago'], IN: ['America/Indiana/Indianapolis', 'America/Chicago'], IA: ['America/Chicago'],
  KS: ['America/Chicago', 'America/Denver'], KY: ['America/New_York', 'America/Chicago'],
  LA: ['America/Chicago'], ME: ['America/New_York'], MD: ['America/New_York'], MA: ['America/New_York'],
  MI: ['America/Detroit', 'America/Menominee'], MN: ['America/Chicago'], MS: ['America/Chicago'],
  MO: ['America/Chicago'], MT: ['America/Denver'], NE: ['America/Chicago', 'America/Denver'],
  NV: ['America/Los_Angeles'], NH: ['America/New_York'], NJ: ['America/New_York'], NM: ['America/Denver'],
  NY: ['America/New_York'], NC: ['America/New_York'], ND: ['America/Chicago', 'America/Denver'],
  OH: ['America/New_York'], OK: ['America/Chicago'], OR: ['America/Los_Angeles', 'America/Boise'],
  PA: ['America/New_York'], RI: ['America/New_York'], SC: ['America/New_York'],
  SD: ['America/Chicago', 'America/Denver'], TN: ['America/New_York', 'America/Chicago'],
  TX: ['America/Chicago', 'America/Denver'], UT: ['America/Denver'], VT: ['America/New_York'],
  VA: ['America/New_York'], WA: ['America/Los_Angeles'], WV: ['America/New_York'], WI: ['America/Chicago'],
  WY: ['America/Denver'], PR: ['America/Puerto_Rico'],
};

/**
 * When calls may be placed, in the callee's local time. A jurisdiction's rules plus any stricter house
 * rule, shared by every pack that names it; the gate stays a pure function of the policy it is given.
 */
export interface CallingPolicy {
  id: string;
  /** For a screen: what the policy allows, in a few words. */
  name: string;
  startHour: number;
  endHour: number;
  /** States that end earlier than `endHour`. */
  stateEndHour: Record<string, number>;
}

/** Some states end earlier than the federal 21:00. Examples, not a complete list. */
export const STATE_END_HOUR: Record<string, number> = { FL: 20, OK: 20, MD: 20 };

export const POLICIES = {
  'us-federal': { id: 'us-federal', name: '8 am to 9 pm local (US federal), earlier where a state requires', startHour: 8, endHour: 21, stateEndHour: STATE_END_HOUR },
  'us-business-hours': { id: 'us-business-hours', name: '9 am to 6 pm local, business hours', startHour: 9, endHour: 18, stateEndHour: {} },
} as const satisfies Record<string, CallingPolicy>;
export type PolicyId = keyof typeof POLICIES;
export const POLICY_IDS = Object.keys(POLICIES) as PolicyId[];
export const DEFAULT_POLICY: PolicyId = 'us-federal';
/** A policy by id; an unknown or missing id is the default, the federal rule. */
export const policyOf = (id: string | null | undefined): CallingPolicy => (id && id in POLICIES ? POLICIES[id as PolicyId] : POLICIES[DEFAULT_POLICY]);

export const START_HOUR = POLICIES['us-federal'].startHour;
export const END_HOUR = POLICIES['us-federal'].endHour;

/**
 * Area code to state, for a contact with no state on file. Deliberately partial: an area code we do not
 * know is a refusal, not a guess. (Area codes also say where a number was issued, not where its owner is.)
 */
const AREA_CODES: Record<string, string> = {
  '212': 'NY', '718': 'NY', '917': 'NY', '213': 'CA', '310': 'CA', '415': 'CA', '619': 'CA', '312': 'IL',
  '773': 'IL', '305': 'FL', '407': 'FL', '813': 'FL', '850': 'FL', '214': 'TX', '512': 'TX', '713': 'TX',
  '915': 'TX', '404': 'GA', '602': 'AZ', '206': 'WA', '303': 'CO', '617': 'MA', '704': 'NC', '980': 'NC',
  '919': 'NC', '949': 'CA', '702': 'NV', '808': 'HI', '907': 'AK',
};

export function stateOf(contact: Contact): string | null {
  if (contact.usState) return contact.usState.toUpperCase();
  const digits = contact.phone.replace(/\D/g, '');
  const area = digits.length === 11 && digits.startsWith('1') ? digits.slice(1, 4) : digits.length === 10 ? digits.slice(0, 3) : '';
  return AREA_CODES[area] ?? null;
}

/** Minutes past local midnight in a zone. */
function localMinutes(now: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

/** How long until the window opens in this zone; 0 if open now. */
function minutesUntilOpen(now: Date, zone: string, startHour: number, endHour: number): number {
  const m = localMinutes(now, zone);
  const open = startHour * 60;
  const close = endHour * 60;
  if (m >= open && m < close) return 0;
  return m < open ? open - m : 24 * 60 - m + open;
}

export function gate(contact: Contact, now: Date, allowlist: ReadonlySet<string>, policy: CallingPolicy = POLICIES[DEFAULT_POLICY]): GateResult {
  const phone = normalize(contact.phone);
  if (!allowlist.has(phone)) return { ok: false, final: true, reason: 'not on the dial allowlist' };
  if (contact.doNotCall) return { ok: false, final: true, reason: 'on the do-not-call list' };
  if (!contact.consent) return { ok: false, final: true, reason: 'no consent to be called' };

  const state = stateOf(contact);
  const zones = state ? STATE_ZONES[state] : undefined;
  if (!state || !zones) return { ok: false, final: true, reason: 'time zone unknown, so the calling window cannot be checked' };

  const endHour = Math.min(policy.endHour, policy.stateEndHour[state] ?? policy.endHour);
  // Every zone must be open. Waiting for the latest opening, then checking again, covers zones whose
  // windows only partly overlap.
  const wait = Math.max(...zones.map((z) => minutesUntilOpen(now, z, policy.startHour, endHour)));
  if (wait > 0) {
    return { ok: false, final: false, reason: `outside the calling window in ${state}`, notBefore: new Date(now.getTime() + wait * 60_000) };
  }
  return { ok: true, zones };
}

export type RuleVerdict = 'pass' | 'block' | 'defer' | 'unchecked';
/** The gate rule by rule, in the order `gate` applies them. */
export interface GateChecks {
  allowlist: RuleVerdict;
  dnc: RuleVerdict;
  consent: RuleVerdict;
  timezone: RuleVerdict;
  window: RuleVerdict;
}

/**
 * The same decision as `gate`, rule by rule, for a screen: rules after the one that decided are
 * 'unchecked', because the gate never looks at them.
 */
export function gateChecks(contact: Contact, now: Date, allowlist: ReadonlySet<string>, policy: CallingPolicy = POLICIES[DEFAULT_POLICY]): GateChecks {
  const out: GateChecks = { allowlist: 'unchecked', dnc: 'unchecked', consent: 'unchecked', timezone: 'unchecked', window: 'unchecked' };
  out.allowlist = allowlist.has(normalize(contact.phone)) ? 'pass' : 'block';
  if (out.allowlist === 'block') return out;
  out.dnc = contact.doNotCall ? 'block' : 'pass';
  if (out.dnc === 'block') return out;
  out.consent = contact.consent ? 'pass' : 'block';
  if (out.consent === 'block') return out;
  const state = stateOf(contact);
  out.timezone = state && STATE_ZONES[state] ? 'pass' : 'block';
  if (out.timezone === 'block') return out;
  const verdict = gate(contact, now, allowlist, policy);
  out.window = verdict.ok ? 'pass' : 'defer';
  return out;
}

/** E.164-ish: digits with a leading +, US numbers given 10 digits get +1. */
export function normalize(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length === 10 ? `+1${digits}` : `+${digits}`;
}

/** Retry an unanswered call later, further apart each time. */
export const retryDelayMs = (attempts: number) => [5, 30, 120][Math.min(attempts - 1, 2)]! * 60_000;
