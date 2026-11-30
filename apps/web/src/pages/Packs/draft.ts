/**
 * The unsent pack draft, one per pack: shared by the editor, the tools pages and the review. Kept in
 * memory for the life of the tab (so leaving the Packs area loses nothing) and mirrored to
 * localStorage as a convenience; the page works the same when storage is unavailable.
 */
import { type PackBody as SchemaBody, withCurrentFields } from '@desk/packs';
import { useSyncExternalStore } from 'react';
import { DEMO } from '../../lib/demo/mode.ts';
import { readJson, STORAGE_KEYS, writeJson } from '../../lib/storage.ts';
import type { PackBody } from '../../lib/types.ts';

export interface CheckResult {
  /** When the check ran (API clock when known). */
  at: string;
  issues: string[];
  /** The body that was checked, as JSON, to tell 'Changed since last check'. */
  hash: string;
  /** The API did not answer: issues are unknown. */
  error?: string;
}

export interface Draft {
  v: 1;
  body: PackBody;
  /** The version whose content the draft started from. */
  sourceVersion: number;
  /** The live version when the edit began: sent as baseVersion, so a publish in between is refused. */
  baseVersion: number;
  /** bodyHash of the source version's body: the draft is dirty when its body differs. */
  sourceHash: string;
  startedAt: string;
  check: CheckResult | null;
  /** Webhook hosts the editor acknowledged as recipients of patient data. */
  acknowledged: string[];
}

/** Demo drafts never mix with drafts of the real API (same origin, same storage). */
const keyOf = (id: string) => STORAGE_KEYS.packDraft(DEMO ? `demo.${id}` : id);

const memory = new Map<string, Draft | null>();
const listeners = new Set<() => void>();

function load(id: string): Draft | null {
  if (memory.has(id)) return memory.get(id) ?? null;
  const d = readJson<Draft | null>(keyOf(id), null);
  const ok = d && d.v === 1 && typeof d.body === 'object' && typeof d.sourceVersion === 'number' && typeof d.sourceHash === 'string' ? d : null;
  memory.set(id, ok);
  return ok;
}

function save(id: string, d: Draft | null) {
  memory.set(id, d);
  writeJson(keyOf(id), d ?? undefined);
  for (const l of listeners) l();
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  const onStorage = (e: StorageEvent) => {
    for (const id of memory.keys())
      if (e.key === keyOf(id)) {
        memory.delete(id);
        cb();
      }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener('storage', onStorage);
  };
};

export const bodyHash = (b: unknown) => JSON.stringify(b);

export function useDraft(id: string): Draft | null {
  return useSyncExternalStore(
    subscribe,
    () => load(id),
    () => null,
  );
}

export const getDraft = (id: string) => load(id);

export const isDirty = (d: Draft | null) => !!d && bodyHash(d.body) !== d.sourceHash;

export function startDraft(id: string, from: { version: number; body: PackBody }, baseVersion: number): Draft {
  // An old version gains the fields added since, set to what it runs with today: not a change.
  const body = withCurrentFields(from.body as unknown as SchemaBody) as unknown as PackBody;
  const d: Draft = { v: 1, body: structuredClone(body), sourceVersion: from.version, baseVersion, sourceHash: bodyHash(body), startedAt: new Date().toISOString(), check: null, acknowledged: [] };
  save(id, d);
  return d;
}

/** Applies a change to the draft body, starting a draft from `from` when there is none. */
export function editDraft(id: string, from: { version: number; body: PackBody }, baseVersion: number, change: (b: PackBody) => void): void {
  const cur = load(id) ?? startDraft(id, from, baseVersion);
  const body = structuredClone(cur.body);
  change(body);
  save(id, { ...cur, body });
}

/** Replaces the whole body (Advanced JSON). */
export function replaceDraftBody(id: string, from: { version: number; body: PackBody }, baseVersion: number, body: PackBody): void {
  const cur = load(id) ?? startDraft(id, from, baseVersion);
  save(id, { ...cur, body });
}

export function patchDraft(id: string, patch: Partial<Omit<Draft, 'v' | 'body'>>): void {
  const cur = load(id);
  if (cur) save(id, { ...cur, ...patch });
}

export function discardDraft(id: string): void {
  save(id, null);
}
