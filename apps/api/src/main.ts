import pg from 'pg';
import { buildApp } from './app.ts';
import { Desk } from './desk.ts';
import { liveKit } from './livekit.ts';
import { Store } from './store.ts';

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const store = new Store(new pg.Pool({ connectionString: env('DATABASE_URL') }));
await store.migrate();
const desk = new Desk(store, liveKit(env('LIVEKIT_URL'), env('LIVEKIT_API_KEY'), env('LIVEKIT_API_SECRET')));
const app = buildApp(desk, env('INTERNAL_TOKEN'));

const RECONCILE_MS = 1000;
let running = false;
const reconciler = setInterval(() => {
  if (running) return; // a slow pass is never overlapped by the next
  running = true;
  desk
    .reconcile()
    .catch((err: unknown) => console.error('reconcile failed', err))
    .finally(() => (running = false));
}, RECONCILE_MS);

const port = Number(process.env.API_PORT ?? 8787);
await app.listen({ host: '127.0.0.1', port });
console.log(`api listening on http://127.0.0.1:${port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(reconciler);
    void app.close().then(() => store.pool.end()).finally(() => process.exit(0));
  });
}
