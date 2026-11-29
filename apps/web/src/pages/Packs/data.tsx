/**
 * What the Packs area reads about one pack: the list of packs, the live version and its body, and the
 * versions. Loaded once per pack id while the area is open, refreshed after a write, on focus and
 * every 30 s (so an editor notices a version made live elsewhere).
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { getActivePack, listPacks, listPackVersions } from '../../lib/api.ts';
import type { ApiResult } from '../../lib/http.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import type { Pack, PackSummary, PackVersionInfo } from '../../lib/types.ts';

type Failure = Extract<ApiResult<unknown>, { ok: false }>;

export interface PackData {
  id: string;
  status: 'loading' | 'ok' | 'error';
  /** Set when status is 'error'. */
  failure: Failure | null;
  packs: PackSummary[] | null;
  active: Pack | null;
  versions: PackVersionInfo[] | null;
  latestVersion: number | null;
  /** The next version a publish creates. */
  nextVersion: number | null;
  /** Open calls on this pack, per version (from the event stream). */
  openByVersion: Array<{ version: number; count: number }>;
  openTotal: number;
  reload(): Promise<void>;
  /** When the data was last loaded. */
  loadedAt: number | null;
}

const Ctx = createContext<PackData | null>(null);

export function PackDataProvider({ id, children }: { id: string; children: ReactNode }) {
  const [packs, setPacks] = useState<PackSummary[] | null>(null);
  const [active, setActive] = useState<Pack | null>(null);
  const [versions, setVersions] = useState<PackVersionInfo[] | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const seq = useRef(0);
  const { calls } = useDeskStream();

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    const [p, a, v] = await Promise.all([listPacks(), getActivePack(id), listPackVersions(id)]);
    if (mine !== seq.current) return;
    if (p.ok) setPacks(p.data);
    if (!a.ok || !v.ok) {
      // A failed refresh keeps what was loaded; the page says it could not refresh.
      setFailure(!a.ok ? a : (v as Failure));
      return;
    }
    setFailure(null);
    setActive((cur) => (cur && cur.version === a.data.version && cur.id === a.data.id ? cur : a.data));
    setVersions([...v.data].sort((x, y) => y.version - x.version));
    setLoadedAt(Date.now());
  }, [id]);

  useEffect(() => {
    setPacks(null);
    setActive(null);
    setVersions(null);
    setFailure(null);
    void reload();
    const t = window.setInterval(() => void reload(), 30_000);
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('focus', onFocus);
    };
  }, [reload]);

  const value = useMemo<PackData>(() => {
    const latest = versions && versions.length ? Math.max(...versions.map((v) => v.version)) : null;
    const per = new Map<number, number>();
    for (const c of calls) if (c.pack?.id === id) per.set(c.pack.version, (per.get(c.pack.version) ?? 0) + 1);
    const openByVersion = [...per.entries()].sort((a, b) => b[0] - a[0]).map(([version, count]) => ({ version, count }));
    return {
      id,
      status: active && versions ? 'ok' : failure ? 'error' : 'loading',
      failure,
      packs,
      active,
      versions,
      latestVersion: latest,
      nextVersion: latest === null ? null : latest + 1,
      openByVersion,
      openTotal: openByVersion.reduce((s, x) => s + x.count, 0),
      reload,
      loadedAt,
    };
  }, [id, active, versions, failure, packs, calls, reload, loadedAt]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePackData(): PackData {
  const v = useContext(Ctx);
  if (!v) throw new Error('usePackData needs PackDataProvider');
  return v;
}

/** 'New calls use it immediately. 3 calls in progress keep their version.' */
export function inProgressSentence(openTotal: number): string {
  if (openTotal === 0) return 'No calls are in progress on this pack.';
  return `${openTotal} ${openTotal === 1 ? 'call' : 'calls'} in progress keep${openTotal === 1 ? 's' : ''} ${openTotal === 1 ? 'its' : 'their'} version.`;
}
