import { describe, expect, it } from 'vitest';
import { BUILT_IN, type Pack, PackCache } from '../src/index.ts';

const body = BUILT_IN.clinic!;
function source(active = 1) {
  const calls: string[] = [];
  let down = false;
  const s = {
    calls,
    active,
    setDown: (d: boolean) => (down = d),
    fetch: async (id: string, version?: number): Promise<Pack> => {
      calls.push(version ? `${id}@${version}` : `${id}@active`);
      await new Promise((r) => setTimeout(r, 5));
      if (down) throw new Error('API down');
      return { id, version: version ?? s.active, body };
    },
  };
  return s;
}

describe('pinned versions', () => {
  it('are fetched once, and concurrent requests share the fetch', async () => {
    const src = source();
    const cache = new PackCache(src);
    const all = await Promise.all(Array.from({ length: 20 }, () => cache.version('clinic', 3)));
    await cache.version('clinic', 3);
    expect(all.every((p) => p.version === 3)).toBe(true);
    expect(src.calls).toEqual(['clinic@3']);
  });
  it('survive the API going down: a version never changes, so memory is enough', async () => {
    const src = source();
    const cache = new PackCache(src);
    await cache.version('clinic', 2);
    src.setDown(true);
    await expect(cache.version('clinic', 2)).resolves.toMatchObject({ version: 2 });
  });
});

describe('the active version', () => {
  it('is cached for its time limit, then asked for again', async () => {
    let now = 0;
    const src = source(1);
    const cache = new PackCache(src, { activeTtlMs: 30_000, now: () => now });
    await cache.current('clinic');
    now = 10_000;
    await cache.current('clinic');
    expect(src.calls).toEqual(['clinic@active']);
    src.active = 2;
    now = 31_000;
    expect(await cache.current('clinic')).toMatchObject({ version: 2 });
  });
  it('an announcement fetches the new version at once, so the next call does not wait', async () => {
    const seen: number[] = [];
    const src = source(1);
    const cache = new PackCache(src, { now: () => 0, onPublished: (p) => seen.push(p.version) });
    await cache.current('clinic');
    await cache.published('clinic', 4);
    expect(seen).toEqual([4]);
    expect(await cache.current('clinic')).toMatchObject({ version: 4 });
    expect(await cache.version('clinic', 4)).toMatchObject({ version: 4 }); // already in memory
    expect(src.calls).toEqual(['clinic@active', 'clinic@4']);
  });
  it('a rollback to an older version is followed too', async () => {
    const src = source(5);
    const cache = new PackCache(src, { now: () => 0 });
    await cache.current('clinic');
    await cache.published('clinic', 2);
    expect(await cache.current('clinic')).toMatchObject({ version: 2 });
  });
  it('stays on the last known version while the API is down, and uses the built-in copy only if it never answered', async () => {
    let now = 0;
    const src = source(3);
    const cache = new PackCache(src, { activeTtlMs: 1000, now: () => now, fallback: (id) => ({ id, version: 0, body }) });
    await cache.current('clinic');
    src.setDown(true);
    now = 5000;
    expect(await cache.current('clinic')).toMatchObject({ version: 3 });
    const fresh = new PackCache(src, { fallback: (id) => ({ id, version: 0, body }) });
    expect(await fresh.current('clinic')).toMatchObject({ version: 0 });
    await expect(new PackCache(src).current('clinic')).rejects.toThrow(/API down/);
  });
});
