import { builtIn, defaultPackId, type Pack, PackCache } from '@desk/packs';
import { createClient } from 'redis';

let cache: PackCache | undefined;
const published: Array<(pack: Pack) => void> = [];

/** Run something whenever a new pack version is announced (for example, render its greeting ahead). */
export function onPackPublished(listener: (pack: Pack) => void): void {
  published.push(listener);
}

/**
 * This process's pack cache. Versions come from the API and are kept for the life of the process; the
 * API's announcements on Redis (`desk:packs`) fetch a new version before any call asks for it. Without
 * Redis, a changed active version is still picked up within the cache's time limit.
 */
export function packs(): PackCache {
  if (cache) return cache;
  const base = process.env.API_URL;
  const headers = { 'x-internal-token': process.env.INTERNAL_TOKEN ?? '' };
  cache = new PackCache(
    {
      fetch: async (id, version) => {
        if (!base) throw new Error('API_URL is not set');
        const res = await fetch(`${base}/internal/packs/${id}${version ? `/versions/${version}` : ''}`, { headers, signal: AbortSignal.timeout(2000) });
        if (!res.ok) throw new Error(`pack ${id}${version ? `@${version}` : ''}: ${res.status}`);
        return (await res.json()) as Pack;
      },
    },
    { fallback: builtIn, onPublished: (pack) => published.forEach((l) => l(pack)) },
  );
  const url = process.env.REDIS_URL;
  if (url) {
    const sub = createClient({ url });
    sub.on('error', (err: unknown) => console.warn('pack announcements unavailable:', err instanceof Error ? err.message : String(err)));
    void sub
      .connect()
      .then(() =>
        sub.subscribe('desk:packs', (raw) => {
          const { id, version } = JSON.parse(raw) as { id: string; version: number };
          void cache!.published(id, version).catch((err: unknown) => console.warn(`pack ${id}@${version}: prefetch failed`, err));
        }),
      )
      .catch(() => {});
    // A job process must be able to exit: the subscription does not hold it open.
    (sub as unknown as { unref?: () => void }).unref?.();
  }
  return cache;
}

/** The pack for a call: the version it was pinned to, or the active one when nothing pinned it. */
export function packFor(pin?: { id: string; version: number } | null): Promise<Pack> {
  return pin ? packs().version(pin.id, pin.version) : packs().current(defaultPackId());
}
