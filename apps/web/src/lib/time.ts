/**
 * Times come from the API clock (copyGuidelines 10). The offset is learned from the Date header of
 * API answers (a claim, say) and from fresh SSE updates, and every timer reads serverNow().
 */
import { useEffect, useState } from 'react';

let offsetMs = 0;
let learned = false;

/** Server minus browser, in ms. */
export const serverOffsetMs = () => offsetMs;

export function noteServerDate(header: string | null | undefined): void {
  if (!header) return;
  const t = Date.parse(header);
  if (Number.isNaN(t)) return;
  // A Date header has 1 s resolution; prefer a finer source once we have one.
  if (!learned) offsetMs = t - Date.now();
}

/** A fresh SSE update's updatedAt was stamped by the server a moment ago. */
export function noteServerTimestamp(iso: string): void {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return;
  const candidate = t - Date.now();
  // The update is at least as old as its transit time, so the largest candidate is the closest.
  offsetMs = learned ? Math.max(offsetMs, candidate) : candidate;
  learned = true;
}

export const serverNow = () => Date.now() + offsetMs;

/** Re-renders every `intervalMs` (default 1 s) and returns the API clock. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    const t = setInterval(() => setNow(serverNow()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
