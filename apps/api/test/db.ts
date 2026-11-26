import pg from 'pg';
import { Store } from '../src/store.ts';

// A dedicated database per test file, so tests can never touch demo data.
const ADMIN = 'postgres://voice:voice@127.0.0.1:5433/voice';

async function admin(sql: string) {
  const c = new pg.Client(ADMIN);
  await c.connect();
  await c.query(sql);
  await c.end();
}

export async function testStore(): Promise<{ store: Store; drop: () => Promise<void> }> {
  const name = `test_${Date.now().toString(36)}_${process.pid}_${Math.random().toString(36).slice(2, 6)}`;
  await admin(`CREATE DATABASE ${name}`);
  const store = new Store(new pg.Pool({ connectionString: ADMIN.replace(/voice$/, name), max: 20 }));
  await store.migrate();
  return {
    store,
    drop: async () => {
      await store.pool.end();
      await admin(`DROP DATABASE ${name}`);
    },
  };
}
