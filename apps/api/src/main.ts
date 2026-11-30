import pg from 'pg';
import { buildApp } from './app.ts';
import { redisInference } from './inference.ts';
import { normalize } from '@desk/domain';
import { Desk } from './desk.ts';
import { Outbound } from './outbound.ts';
import { Packs } from './packs.ts';
import { Billing, type UsageEvent } from './billing.ts';
import { identityProviderFromEnv } from './access.ts';
import { createHash } from 'node:crypto';
import { masterKeyFromEnv, Secrets } from './secrets.ts';
import { defaultPackId } from '@desk/packs';
import { liveKit } from './livekit.ts';
import { connectRedis, redisBus, redisLease, redisLiveness } from './shared.ts';
import { Store } from './store.ts';

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const store = new Store(new pg.Pool({ connectionString: env('DATABASE_URL') }));
await store.migrate();
const redis = await connectRedis(env('REDIS_URL'));
// Workers subscribe to this: a publish or rollback is fetched before the next call needs it.
const packChanges = redisBus<{ id: string; version: number }>(redis, 'desk:packs');
// Secrets for pack tools: sealed with SECRETS_KEY; a rotation is announced so workers drop the old value.
const secretChanges = redisBus<{ name: string; orgId: string }>(redis, 'desk:secrets');
const secrets = new Secrets(store.pool, masterKeyFromEnv(), (name, orgId) => secretChanges.publish({ name, orgId }));
const packs = new Packs(store.pool, (id, version) => packChanges.publish({ id, version }), undefined, (orgId, names) => secrets.exists(orgId, names));
await packs.seed();
// Usage events go out on Redis as they are recorded: every instance's live billing view sees them.
const usageFeed = redisBus<UsageEvent[]>(redis, 'desk:usage');
const billing = new Billing(store.pool, (events) => usageFeed.publish(events));
await billing.seed();
const desk = new Desk(
  store,
  liveKit(env('LIVEKIT_URL'), env('LIVEKIT_API_KEY'), env('LIVEKIT_API_SECRET')),
  Date.now,
  redisLiveness(redis),
  redisBus(redis, 'desk:calls'),
  { queue: new Outbound(store.pool, defaultPackId()), allowlist: dialAllowlist() },
  { store: packs, packId: defaultPackId() },
  secrets,
  billing,
);

/**
 * Numbers this deployment may ever ring: DIAL_ALLOWLIST (yours, filled in by you) and our own number
 * (calling ourselves is the loopback test). Everything else is refused by the gate.
 */
function dialAllowlist(): Set<string> {
  const listed = (process.env.DIAL_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const own = process.env.PHONE_NUMBER ? [process.env.PHONE_NUMBER] : [];
  // Development only: fictional 212-555-01xx numbers, answered by eval/sim/outbound.ts, never a phone.
  const simulated = process.env.SIM_DIAL === '1' ? Array.from({ length: 100 }, (_, i) => `+121255501${String(i).padStart(2, '0')}`) : [];
  return new Set([...listed, ...own, ...simulated].map(normalize));
}
const stopListening = await desk.start();
const lease = redisLease(redis, 'desk:reconciler', 5_000);
// Workers and preflight report model refusals here; it expires on its own (inference.ts).
// Who is asking (access.ts): the desk's own sign-in by default; AUTH_PROVIDER=oidc for Auth0, Descope or
// any OpenID Connect issuer. Sessions are signed with SESSION_SECRET, or a key derived from INTERNAL_TOKEN.
const sessionSecret = process.env.SESSION_SECRET ?? createHash('sha256').update(`desk-session:${env('INTERNAL_TOKEN')}`).digest('hex');
const identity = identityProviderFromEnv(store.pool, process.env, sessionSecret);
console.log(`api: identity by ${identity.name === 'session' ? "the desk's own sign-in (no passwords)" : identity.name}`);
const app = buildApp(desk, env('INTERNAL_TOKEN'), { inference: redisInference(redis), usageFeed, identity });

const RECONCILE_MS = 1000;
// A new month makes every enabled account a provisioned seat again. Checked each minute; idempotent.
let lastSeatCheck = 0;
const seatsEachMinute = async () => {
  if (Date.now() - lastSeatCheck < 60_000) return;
  lastSeatCheck = Date.now();
  await billing.provisionSeats(new Date());
};
let running = false;
const reconciler = setInterval(() => {
  if (running) return; // a slow pass is never overlapped by the next
  running = true;
  lease
    .hold()
    .then((leader) => (leader ? Promise.all([desk.reconcile(), desk.dialDue(), seatsEachMinute()]) : undefined))
    .catch((err: unknown) => console.error('reconcile failed', err))
    .finally(() => (running = false));
}, RECONCILE_MS);

const port = Number(process.env.API_PORT ?? 8787);
await app.listen({ host: '127.0.0.1', port });
console.log(`api listening on http://127.0.0.1:${port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(reconciler);
    void app
      .close()
      .then(() => Promise.all([stopListening(), lease.release()]))
      .then(() => Promise.all([store.pool.end(), redis.close()]))
      .finally(() => process.exit(0));
  });
}
