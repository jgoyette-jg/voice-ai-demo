import type { Pack } from './schema.ts';

/**
 * Packs in an agent worker. A version never changes once published, so a fetched version is cached for
 * the life of the process: every call after the first one on a version reads memory. Which version is
 * active can change at any moment; that answer is cached briefly, refreshed when the API announces a
 * publish, and served stale if the API cannot be reached.
 */
export class PackCache {
  private readonly versions = new Map<string, Pack>();
  private readonly pending = new Map<string, Promise<Pack>>();
  private readonly active = new Map<string, { pack: Pack; at: number }>();

  constructor(
    private readonly source: {
      /** One version, or the active one when `version` is undefined. */
      fetch(id: string, version?: number): Promise<Pack>;
    },
    private readonly opts: {
      /** How long "which version is active" is trusted without an announcement. */
      activeTtlMs?: number;
      /** Used only when the API has never answered: the built-in copy, so calls still work. */
      fallback?: (id: string) => Pack | undefined;
      now?: () => number;
      onPublished?: (pack: Pack) => void;
    } = {},
  ) {}

  private get ttl() {
    return this.opts.activeTtlMs ?? 30_000;
  }
  private now() {
    return (this.opts.now ?? Date.now)();
  }

  /** A pinned version: fetched once, then from memory. Concurrent requests share one fetch. */
  async version(id: string, version: number): Promise<Pack> {
    const key = `${id}@${version}`;
    const hit = this.versions.get(key);
    if (hit) return hit;
    let p = this.pending.get(key);
    if (!p) {
      p = this.source.fetch(id, version).then((pack) => {
        this.versions.set(key, pack);
        return pack;
      });
      p.finally(() => this.pending.delete(key)).catch(() => {});
      this.pending.set(key, p);
    }
    return p;
  }

  /** The active version: cached for a short while, stale if the API is down, built-in if it never answered. */
  async current(id: string): Promise<Pack> {
    const cached = this.active.get(id);
    if (cached && this.now() - cached.at < this.ttl) return cached.pack;
    try {
      const pack = await this.source.fetch(id);
      this.remember(pack);
      return pack;
    } catch (err) {
      if (cached) return cached.pack;
      const fallback = this.opts.fallback?.(id);
      if (fallback) {
        console.warn(`pack ${id}: API unreachable, using the built-in copy (${err instanceof Error ? err.message : String(err)})`);
        return fallback;
      }
      throw err;
    }
  }

  /** The API announced a publish or a rollback: fetch it now, so the next call does not wait. */
  async published(id: string, version: number): Promise<void> {
    const pack = await this.version(id, version);
    this.remember(pack);
    this.opts.onPublished?.(pack);
  }

  private remember(pack: Pack) {
    this.versions.set(`${pack.id}@${pack.version}`, pack);
    // What the API says is active is authoritative, including a rollback to an older version.
    this.active.set(pack.id, { pack, at: this.now() });
  }
}
