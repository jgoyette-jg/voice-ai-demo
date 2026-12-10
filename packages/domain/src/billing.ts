/**
 * Billing, the pure part: what can be charged (item codes), what a stretch of a call is made of, and how
 * usage becomes money. No clock, no I/O, like the dial gate.
 *
 * Usage is recorded as it happens, one event per chargeable fact, each with an item code and a
 * quantity. An org's price book gives each code a price, and $0 is a price: usage priced at $0 is still
 * recorded and shown, it just costs nothing. A usage event keeps the price in force when it happened,
 * so changing a price never rewrites what was already used.
 */
import type { CallState } from './states.ts';

export type ItemUnit = 'second' | 'call' | 'request' | 'seat-month';

export interface ItemCode {
  code: string;
  name: string;
  unit: ItemUnit;
  /** What the code counts, for a statement. */
  description: string;
}

export const ITEM_CODES = [
  { code: 'CALL-AI-SEC', name: 'AI agent time', unit: 'second', description: 'Seconds the AI intake is on a call: answering, gathering details, keeping the caller company, bridging.' },
  { code: 'CALL-INTERP-SEC', name: 'Interpreted time', unit: 'second', description: 'Seconds of live interpretation between the caller and an operator.' },
  { code: 'CALL-OPERATOR-SEC', name: 'Operator time', unit: 'second', description: 'Seconds an operator holds a call, from claiming it to the end.' },
  { code: 'CALL-OUTBOUND-ATTEMPT', name: 'Outbound dial', unit: 'call', description: 'Each outbound call the desk places, answered or not.' },
  { code: 'TOOL-BUILTIN', name: 'Built-in tool call', unit: 'request', description: 'Each built-in tool the AI ran successfully (asking for a person, a callback).' },
  { code: 'TOOL-WEBHOOK', name: 'Webhook tool call', unit: 'request', description: "Each call the AI made to one of the org's own APIs that succeeded." },
  { code: 'SEAT-PROVISIONED', name: 'Operator seat (provisioned)', unit: 'seat-month', description: 'Each operator account that exists during the month, used or not.' },
  { code: 'SEAT-ACTIVE', name: 'Operator seat (active)', unit: 'seat-month', description: 'Each operator account that signed in or took a call during the month.' },
] as const satisfies readonly ItemCode[];

export type Code = (typeof ITEM_CODES)[number]['code'];
export const CODES = ITEM_CODES.map((c) => c.code) as Code[];
export const isCode = (v: unknown): v is Code => typeof v === 'string' && (CODES as string[]).includes(v);
export const itemOf = (code: string): ItemCode | undefined => ITEM_CODES.find((c) => c.code === code);

/**
 * What a stretch of a call in one state is billed as. A segment ends at each state change, so a call is
 * metered while it happens, not only when it ends.
 * - The AI is on the line from answering until the interpreter takes over (it leaves at `live`).
 * - An operator holds the call from `claimed` until it ends, including a degraded stretch.
 * - Interpretation is billed only while `live` and the caller speaks a language other than the staff's:
 *   a caller in the staff's language is passed straight through.
 * - An in-person session has no AI intake: before `live` it is only the staff member's time.
 */
export function segmentCodes(state: CallState, ctx: { interpreted: boolean; inPerson?: boolean }): Code[] {
  if (ctx.inPerson && (state === 'claimed' || state === 'bridging')) return ['CALL-OPERATOR-SEC'];
  switch (state) {
    case 'ai_active':
    case 'offered':
      return ['CALL-AI-SEC'];
    case 'claimed':
    case 'bridging':
      return ['CALL-AI-SEC', 'CALL-OPERATOR-SEC'];
    case 'live':
      return ctx.interpreted ? ['CALL-OPERATOR-SEC', 'CALL-INTERP-SEC'] : ['CALL-OPERATOR-SEC'];
    case 'degraded':
      return ['CALL-OPERATOR-SEC'];
    case 'queued':
    case 'dialing':
    case 'ended':
      return [];
  }
}

/** A price in an org's price book. Money is in micro-dollars: integers, never floating point. */
export interface Price {
  id: number;
  code: string;
  /** Per `per` units of the code's unit: $0.06 per 60 seconds is { unitMicros: 60000, per: 60 }. */
  unitMicros: number;
  per: number;
  /** 'call': each call's quantity is rounded up to a whole `per` before pricing (telephony minutes). */
  rounding: 'exact' | 'call';
}

export interface Usage {
  code: string;
  quantity: number;
  callId: string | null;
  priceId: number | null;
}

export interface StatementLine {
  code: string;
  name: string;
  unit: ItemUnit;
  /** Raw usage, in the code's unit. */
  quantity: number;
  /** Billed units after rounding (minutes for a per-60-seconds price). */
  billedUnits: number;
  /** The price, when one price covered the whole period; null when it changed or none was set. */
  unitMicros: number | null;
  per: number | null;
  amountMicros: number;
  events: number;
}

/**
 * Usage into money, by code. Per-call rounding groups by call and by the price in force, so a price
 * change mid-call is rated at each price for its own part. Usage with no price is tracked at $0.
 */
export function rate(usage: Usage[], prices: ReadonlyMap<number, Price>): StatementLine[] {
  const lines = new Map<string, StatementLine & { priceIds: Set<number | null> }>();
  const groups = new Map<string, { code: string; price: Price | undefined; quantity: number }>();
  for (const u of usage) {
    const item = itemOf(u.code);
    const line =
      lines.get(u.code) ??
      { code: u.code, name: item?.name ?? u.code, unit: item?.unit ?? 'request', quantity: 0, billedUnits: 0, unitMicros: null, per: null, amountMicros: 0, events: 0, priceIds: new Set() };
    line.quantity += u.quantity;
    line.events += 1;
    line.priceIds.add(u.priceId);
    lines.set(u.code, line);
    const price = u.priceId === null ? undefined : prices.get(u.priceId);
    const key = price?.rounding === 'call' ? `${u.code}|${u.priceId}|${u.callId ?? '-'}` : `${u.code}|${u.priceId}`;
    const g = groups.get(key) ?? { code: u.code, price, quantity: 0 };
    g.quantity += u.quantity;
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    const line = lines.get(g.code)!;
    if (!g.price) continue;
    const units = g.price.rounding === 'call' ? Math.ceil(g.quantity / g.price.per - 1e-9) : g.quantity / g.price.per;
    line.billedUnits += units;
    line.amountMicros += Math.round(units * g.price.unitMicros);
  }
  return [...lines.values()]
    .map(({ priceIds, ...line }) => {
      const only = priceIds.size === 1 ? [...priceIds][0] : undefined;
      const price = only === undefined || only === null ? undefined : prices.get(only);
      return { ...line, billedUnits: Number(line.billedUnits.toFixed(4)), unitMicros: price?.unitMicros ?? (priceIds.size === 1 && only === null ? 0 : null), per: price?.per ?? null };
    })
    .sort((a, b) => CODES.indexOf(a.code as Code) - CODES.indexOf(b.code as Code));
}

/** A billing period: a calendar month in UTC, 'YYYY-MM'. */
export const periodOf = (at: Date): string => at.toISOString().slice(0, 7);
export function periodBounds(period: string): { from: Date; to: Date } {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return { from: new Date(Date.UTC(y, m - 1, 1)), to: new Date(Date.UTC(y, m, 1)) };
}

/** $1.25 from 1250000 micro-dollars; amounts under a cent keep their digits ($0.0020). */
export function formatMoney(micros: number): string {
  const dollars = micros / 1e6;
  const digits = micros !== 0 && Math.abs(micros) < 10_000 ? 4 : 2;
  return `$${dollars.toFixed(digits)}`;
}
