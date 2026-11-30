/**
 * The calling window and the gate, estimated in the browser from packages/domain/src/gate.ts (the same
 * tables and the same `gate` function the API runs). It is an Estimate: the API checks again when the
 * call is due, and only the API can check the dial allowlist for a real number.
 */
import { type CallingPolicy, gate, policyOf, STATE_ZONES, stateOf } from '@desk/domain';
import { timeInZone, weekdayTime } from '../../lib/format.ts';

export const STATE_NAMES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
  NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  PR: 'Puerto Rico',
};

/** Every state the gate knows, sorted by name, for the state select. */
export const STATE_OPTIONS = Object.keys(STATE_ZONES)
  .map((code) => ({ code, name: STATE_NAMES[code] ?? code }))
  .sort((a, b) => a.name.localeCompare(b.name));

const ZONE_LABELS: Record<string, string> = {
  'America/New_York': 'Eastern',
  'America/Detroit': 'Eastern',
  'America/Indiana/Indianapolis': 'Eastern',
  'America/Chicago': 'Central',
  'America/Menominee': 'Central',
  'America/Denver': 'Mountain',
  'America/Boise': 'Mountain',
  'America/Phoenix': 'Arizona',
  'America/Los_Angeles': 'Pacific',
  'America/Anchorage': 'Alaska',
  'America/Adak': 'Hawaii-Aleutian',
  'Pacific/Honolulu': 'Hawaii',
  'America/Puerto_Rico': 'Atlantic',
};

/** 'Central' for America/Chicago; the zone's last segment when unknown. */
export const zoneLabel = (zone: string) => ZONE_LABELS[zone] ?? zone.split('/').pop()!.replace(/_/g, ' ');

/** Distinct zone labels of a state, in the gate's order ('Central', 'Mountain'). */
export function zonesOf(state: string | null | undefined): Array<{ zone: string; label: string }> {
  const zones = state ? STATE_ZONES[state.toUpperCase()] : undefined;
  if (!zones) return [];
  const seen = new Set<string>();
  const out: Array<{ zone: string; label: string }> = [];
  for (const zone of zones) {
    const label = zoneLabel(zone);
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ zone, label });
  }
  return out;
}

/** 'Central and Mountain', 'Eastern'. */
export function zoneList(labels: string[]): string {
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** '07:00 Central · 06:00 Mountain' for a time at the callee, or null when the zone is unknown. */
export function calleeTimes(iso: string | number | Date, state: string | null | undefined): string | null {
  const zones = zonesOf(state);
  if (!zones.length) return null;
  return zones.map((z) => `${timeInZone(iso, z.zone)} ${z.label}`).join(' · ');
}

export interface CallingWindow {
  state: string;
  stateName: string;
  zones: Array<{ zone: string; label: string; localTime: string }>;
  startHour: number;
  endHour: number;
  /** The state ends earlier than the federal 21:00 (FL, OK, MD in gate.ts). */
  stateRule: boolean;
  openNow: boolean;
  /** When every zone is open next (null when open now). */
  nextOpen: Date | null;
  /** 'Texas: 08:00-21:00 in both Central and Mountain time.' */
  sentence: string;
  /** 'Open now.' / 'Closed now. Opens Tue 08:00 your time (08:00 Central).' */
  status: string;
}

/** A contact that passes every rule but the clock, so `gate` answers only the window question. */
const PROBE_PHONE = '+10000000000';
const PROBE_ALLOWLIST: ReadonlySet<string> = new Set([PROBE_PHONE]);

/** The window under a pack's calling policy (the federal rule when none is given). */
export function callingWindow(state: string | null | undefined, now: Date, policy: CallingPolicy = policyOf(null)): CallingWindow | null {
  const code = state?.toUpperCase() ?? '';
  const zones = zonesOf(code);
  if (!zones.length) return null;
  const endHour = Math.min(policy.endHour, policy.stateEndHour[code] ?? policy.endHour);
  const verdict = gate({ phone: PROBE_PHONE, consent: true, doNotCall: false, usState: code }, now, PROBE_ALLOWLIST, policy);
  const openNow = verdict.ok;
  const nextOpen = !verdict.ok && !verdict.final ? verdict.notBefore : null;
  const stateName = STATE_NAMES[code] ?? code;
  const labels = zones.map((z) => z.label);
  const range = `${hh(policy.startHour)}-${hh(endHour)}`;
  const where = labels.length > 1 ? `in both ${zoneList(labels)} time` : `${labels[0]} time`;
  const sentence = `${stateName}: ${range} ${where}.`;
  const status = openNow
    ? 'Open now.'
    : nextOpen
      ? `Closed now. Opens ${weekdayTime(nextOpen)} your time (${calleeTimes(nextOpen, code)}).`
      : 'Closed now.';
  return {
    state: code,
    stateName,
    zones: zones.map((z) => ({ ...z, localTime: timeInZone(now, z.zone) })),
    startHour: policy.startHour,
    endHour,
    stateRule: endHour !== policy.endHour,
    openNow,
    nextOpen,
    sentence,
    status,
  };
}

/** The state the gate will use: the chosen one, else a guess from the area code (null: blocked). */
export function effectiveState(usState: string | null, phone: string): { state: string | null; guessed: boolean } {
  if (usState) return { state: usState.toUpperCase(), guessed: false };
  const guess = stateOf({ phone, consent: true, doNotCall: false, usState: null });
  return { state: guess && STATE_ZONES[guess] ? guess : null, guessed: guess !== null };
}

/** The fictional 212-555-0100..0199 numbers SIM_DIAL puts on the allowlist (apps/api/src/main.ts). */
export function isSimulatedNumber(phone: string): boolean {
  const d = phone.replace(/\D/g, '');
  const ten = d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
  return /^21255501\d\d$/.test(ten);
}

/** The API's phone check (apps/api/src/app.ts QueueBody). */
export const PHONE_PATTERN = /^\+?[\d\s().-]{10,20}$/;

export type EstimateRule = 'allowlist' | 'dnc' | 'consent' | 'timezone' | 'window';
export type EstimateVerdict = 'pass' | 'block' | 'defer' | 'unchecked' | 'unknown';

export interface GateEstimate {
  rules: Record<EstimateRule, EstimateVerdict>;
  /** The headline: 'Will be blocked: no consent'. */
  headline: string;
  tone: 'blocked' | 'check' | 'live' | 'neutral';
  window: CallingWindow | null;
  state: string | null;
  guessed: boolean;
}

/**
 * Rule by rule, in the gate's order. The allowlist is 'unknown' unless the number is a simulated one
 * with SIM_DIAL on: this page cannot see the allowlist, so it says so instead of guessing.
 */
export function estimateGate(
  input: { phone: string; usState: string | null; consent: boolean; doNotCall: boolean; simDial: boolean | null; policy?: string | undefined },
  now: Date,
): GateEstimate {
  const { state, guessed } = effectiveState(input.usState, input.phone);
  const window = callingWindow(state, now, policyOf(input.policy));
  const rules: Record<EstimateRule, EstimateVerdict> = { allowlist: 'unknown', dnc: 'unchecked', consent: 'unchecked', timezone: 'unchecked', window: 'unchecked' };
  if (input.simDial === true && isSimulatedNumber(input.phone)) rules.allowlist = 'pass';
  const result = (headline: string, tone: GateEstimate['tone']): GateEstimate => ({ rules, headline, tone, window, state, guessed });
  rules.dnc = input.doNotCall ? 'block' : 'pass';
  if (input.doNotCall) return result('Will be blocked: never dialed (do-not-call)', 'blocked');
  rules.consent = input.consent ? 'pass' : 'block';
  if (!input.consent) return result('Will be blocked: no consent', 'blocked');
  rules.timezone = window ? 'pass' : 'block';
  if (!window) return result('Will be blocked: choose a state', 'blocked');
  rules.window = window.openNow ? 'pass' : 'defer';
  if (!window.openNow) return result(`Will wait for the calling window: first try ${window.nextOpen ? `${weekdayTime(window.nextOpen)} your time` : 'at the next opening'}`, 'check');
  if (rules.allowlist === 'pass') return result('Due now: the queue dials it next', 'live');
  return result('Due now, if the number is on the dial allowlist', 'neutral');
}
