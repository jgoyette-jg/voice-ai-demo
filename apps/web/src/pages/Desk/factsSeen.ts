/**
 * Which brief facts this tab has already shown, per call (S03 'New' chips). The facts in a brief when
 * this tab first sees it are the baseline; a fact that arrives later is new until 'Mark seen', or
 * until the brief panel has been focused for 3 s. Tab memory only: nothing is stored or sent.
 */
import { useSyncExternalStore } from 'react';

const seen = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
let version = 0;

const emit = () => {
  version += 1;
  for (const l of listeners) l();
};

/** Records the first brief this tab sees for a call. Later calls for the same id change nothing. */
export function baselineFacts(callId: string, facts: readonly string[] | undefined): void {
  if (!facts || seen.has(callId)) return;
  seen.set(callId, new Set(facts));
  emit();
}

/** Facts not shown before, in brief order. Empty until a baseline exists. */
export function newFactsOf(callId: string, facts: readonly string[] | undefined): string[] {
  const s = seen.get(callId);
  if (!s || !facts) return [];
  return facts.filter((f) => !s.has(f));
}

export function markFactsSeen(callId: string, facts: readonly string[] | undefined): void {
  if (!facts) return;
  const s = seen.get(callId) ?? new Set<string>();
  let changed = !seen.has(callId);
  for (const f of facts)
    if (!s.has(f)) {
      s.add(f);
      changed = true;
    }
  seen.set(callId, s);
  if (changed) emit();
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/** Re-renders when any call's seen facts change. */
export function useFactsSeenVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}
