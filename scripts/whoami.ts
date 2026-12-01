/**
 * Who the simulations are on the desk: signs in with DESCOPE_ACCESS_KEY (eval/sim/session.ts) in each
 * org and prints GET /api/me. Never prints the key or the session.
 *   pnpm tsx --env-file=.env scripts/whoami.ts
 */
import { signIn } from '../eval/sim/session.ts';

const API = process.env.API_URL ?? 'http://127.0.0.1:8787';
for (const org of ['riverside', 'bayview']) {
  try {
    await signIn(org);
    const r = await fetch(`${API}/api/me`);
    console.log(org, r.status, await r.text());
  } catch (err) {
    console.log(org, 'failed:', (err as Error).message);
  }
}
