/**
 * Which tools name each secret, computed in the browser over every version of every pack
 * (GET /api/packs, /:id/versions, /:id/versions/:v). A published version never changes, so its body
 * is fetched once per page load and kept in memory; only the version lists are re-read on refresh.
 */
import { useEffect, useState } from 'react';
import { getPackVersion, listPacks, listPackVersions } from '../../lib/api.ts';
import type { Pack, PackSummary } from '../../lib/types.ts';

export interface SecretRef {
  packId: string;
  packName: string;
  version: number;
  live: boolean;
  /** Tool names in this version whose webhook handler names the secret. */
  tools: Array<{ name: string; enabled: boolean }>;
}

export interface ReferenceState {
  status: 'loading' | 'ok' | 'partial' | 'error';
  /** Secret name to the versions that name it, live first, then newest first. */
  bySecret: Map<string, SecretRef[]>;
  packs: PackSummary[];
  /** Plain words for what could not be checked. */
  error: string | null;
}

const bodies = new Map<string, Pack>();

async function versionBody(id: string, version: number): Promise<Pack | string> {
  const key = `${id}@${version}`;
  const hit = bodies.get(key);
  if (hit) return hit;
  const r = await getPackVersion(id, version);
  if (!r.ok) return r.error;
  bodies.set(key, r.data);
  return r.data;
}

/** The webhook tools of one body that name each secret. Same rule as secretsUsed in @desk/packs. */
function toolsBySecret(pack: Pack): Map<string, SecretRef['tools']> {
  const out = new Map<string, SecretRef['tools']>();
  for (const t of pack.body.tools ?? []) {
    if (t.handler.kind !== 'webhook') continue;
    const list = out.get(t.handler.secret) ?? [];
    list.push({ name: t.name, enabled: t.enabled !== false });
    out.set(t.handler.secret, list);
  }
  return out;
}

async function inBatches<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return out;
}

export async function loadReferences(): Promise<Omit<ReferenceState, 'status'> & { status: 'ok' | 'partial' | 'error' }> {
  const packs = await listPacks();
  if (!packs.ok) return { status: 'error', bySecret: new Map(), packs: [], error: `Could not read packs: ${packs.error}` };
  const bySecret = new Map<string, SecretRef[]>();
  const failures: string[] = [];
  for (const p of packs.data) {
    const versions = await listPackVersions(p.id);
    if (!versions.ok) {
      failures.push(`${p.id} versions (${versions.error})`);
      continue;
    }
    const results = await inBatches(versions.data, 4, async (v) => ({ v, body: await versionBody(p.id, v.version) }));
    for (const { v, body } of results) {
      if (typeof body === 'string') {
        failures.push(`${p.id} v${v.version} (${body})`);
        continue;
      }
      for (const [secret, tools] of toolsBySecret(body)) {
        const list = bySecret.get(secret) ?? [];
        list.push({ packId: p.id, packName: p.name, version: v.version, live: v.active || v.version === p.activeVersion, tools });
        bySecret.set(secret, list);
      }
    }
  }
  for (const list of bySecret.values()) list.sort((a, b) => Number(b.live) - Number(a.live) || a.packId.localeCompare(b.packId) || b.version - a.version);
  const error = failures.length ? `Could not check ${failures.slice(0, 3).join(', ')}${failures.length > 3 ? ` and ${failures.length - 3} more` : ''}.` : null;
  return { status: failures.length ? 'partial' : 'ok', bySecret, packs: packs.data, error };
}

export function useSecretReferences(nonce: number): ReferenceState {
  const [state, setState] = useState<ReferenceState>({ status: 'loading', bySecret: new Map(), packs: [], error: null });
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: s.status === 'loading' || s.packs.length === 0 ? 'loading' : s.status }));
    void loadReferences()
      .then((r) => {
        if (live) setState(r);
      })
      .catch((e: unknown) => {
        if (live) setState({ status: 'error', bySecret: new Map(), packs: [], error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      live = false;
    };
  }, [nonce]);
  return state;
}

/** Whether a live version names the secret (removing it breaks calls). */
export const liveRefs = (refs: SecretRef[] | undefined) => (refs ?? []).filter((r) => r.live);
