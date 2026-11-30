import { createClient } from 'redis';

/** How long a retrieved value is kept in memory without an announcement. */
const TTL_MS = 5 * 60_000;

export type SecretLookup = (name: string, callId?: string) => Promise<string>;

/**
 * Keyed by org and name: two orgs may each have a secret of the same name, and a worker serves calls of
 * both. A call's org never changes, so it is remembered from the first answer for that call.
 */
let cache: Map<string, { value: string; at: number }> | undefined;
const orgOfCall = new Map<string, string>();

/**
 * Secrets for this worker's webhook tools: retrieved from the API's internal endpoint (which decrypts
 * them and records the retrieval with the call), kept in memory for a few minutes, and dropped at once
 * when the API announces a rotation or deletion on Redis. Never written to disk or logged.
 */
export function workerSecrets(): SecretLookup {
  if (!cache) {
    cache = new Map();
    const url = process.env.REDIS_URL;
    if (url) {
      const sub = createClient({ url });
      sub.on('error', () => {});
      void sub
        .connect()
        .then(() =>
          sub.subscribe('desk:secrets', (raw) => {
            const { name, orgId } = JSON.parse(raw) as { name: string; orgId?: string };
            cache!.delete(`${orgId}/${name}`);
          }),
        )
        .catch(() => {});
      (sub as unknown as { unref?: () => void }).unref?.();
    }
  }
  const memory = cache;
  return async (name, callId) => {
    if (!callId) throw new Error(`secret "${name}": a secret is retrieved for a call, and none was named`);
    const known = orgOfCall.get(callId);
    const hit = known ? memory.get(`${known}/${name}`) : undefined;
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const base = process.env.API_URL;
    if (!base) throw new Error('API_URL is not set');
    const q = new URLSearchParams({ ...(callId ? { callId } : {}), worker: `pid-${process.pid}` });
    const res = await fetch(`${base}/internal/secrets/${encodeURIComponent(name)}?${q}`, {
      headers: { 'x-internal-token': process.env.INTERNAL_TOKEN ?? '' },
      signal: AbortSignal.timeout(2000),
    });
    if (res.status === 404) throw new Error(`secret "${name}" does not exist`);
    if (!res.ok) throw new Error(`secrets unavailable (${res.status})`);
    const { value, orgId } = (await res.json()) as { value: string; orgId: string };
    orgOfCall.set(callId, orgId);
    memory.set(`${orgId}/${name}`, { value, at: Date.now() });
    return value;
  };
}
