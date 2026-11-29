/**
 * Formatting helpers. Numbers, ids, timers and versions render in mono (components/Mono.tsx); these
 * produce the strings. Phones only ever appear as 'ending 0142' (copyGuidelines 6): there is no
 * function here that returns more of a number than its last four digits.
 */

/** The last four digits of a phone, or null when there are fewer than four. Never more. */
export function phoneLast4(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

/** 'ending 0142'. Accepts a full number (masked here) or an API-provided last 4. */
export function maskPhone(phoneOrLast4: string | null | undefined): string {
  const last4 = phoneLast4(phoneOrLast4);
  return last4 ? `ending ${last4}` : 'number not shown';
}

/** The first 8 characters of a call uuid: what tables and headers show. */
export const shortId = (id: string) => id.slice(0, 8);

/** 'm:ss' under an hour, 'h:mm:ss' over. Negative clamps to 0. */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** 'mm:ss' always two-digit minutes, for call elapsed and durations ('08:14'). */
export function clock2(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${String(m).padStart(2, '0')}:${s}`;
}

/** Milliseconds for latency: '640 ms', '1.4 s', '–' when unknown. */
export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '–';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** '34 s', '2 min', '3 h': for 'updated 34 s ago'. */
export function ageWords(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Local time of day, 24 h: '10:42' or with seconds '10:42:07'. */
export function timeOfDay(iso: string | number | Date, opts: { seconds?: boolean } = {}): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${opts.seconds ? `:${pad(d.getSeconds())}` : ''}`;
}

/** '28 Nov' or '28 Nov 10:42'. */
export function shortDate(iso: string | number | Date, opts: { time?: boolean } = {}): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  const day = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return opts.time ? `${day} ${timeOfDay(d)}` : day;
}

/** 'Tue 08:00' in the operator's time, for outbound next tries. */
export function weekdayTime(iso: string | number | Date): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  return `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${timeOfDay(d)}`;
}

/** A time in another IANA zone: '07:00 Central'. */
export function timeInZone(iso: string | number | Date, zone: string): string {
  const d = new Date(iso);
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  } catch {
    return '–';
  }
}

/** '1 call', '3 calls'. */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** '1,204/4000' style counters. */
export const count = (n: number) => n.toLocaleString('en-US');

/** 'clinic v7' */
export const packPin = (pack: { id: string; version: number } | null | undefined) => (pack ? `${pack.id} v${pack.version}` : 'no pack');
