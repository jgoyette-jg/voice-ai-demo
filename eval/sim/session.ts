/**
 * The simulations and scripts call the desk's /api as an operator would, so they sign in like one,
 * through Descope (docs/decisions.md, 21): a Descope access key (DESCOPE_ACCESS_KEY, an admin in the
 * riverside and bayview tenants) is exchanged for a session in the chosen org, and every later request
 * to the API carries it as a bearer. Nothing else is touched.
 *
 *   await signIn()            the clinic's org (riverside)
 *   await signIn('bayview')   the insurer's org
 *
 * Sessions are short (minutes), so a long run re-exchanges the key before the session ends.
 */
import DescopeClient from '@descope/node-sdk';

const API = process.env.API_URL ?? 'http://127.0.0.1:8787';
const plainFetch = globalThis.fetch;
let session: { jwt: string; exp: number; org: string } | null = null;

async function exchange(org: string): Promise<void> {
  const projectId = process.env.DESCOPE_PROJECT_ID;
  const accessKey = process.env.DESCOPE_ACCESS_KEY;
  if (!projectId || !accessKey) throw new Error('set DESCOPE_PROJECT_ID and DESCOPE_ACCESS_KEY in .env (see .env.example)');
  const info = await DescopeClient({ projectId }).exchangeAccessKey(accessKey, { selectedTenant: org }, { audience: projectId });
  session = { jwt: info.jwt, exp: Number(info.token.exp ?? 0) * 1000, org };
}

export async function signIn(org = 'riverside'): Promise<void> {
  await exchange(org);
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!session || !url.startsWith(`${API}/api/`)) return plainFetch(input, init);
    if (session.exp - Date.now() < 60_000) await exchange(session.org);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${session!.jwt}`);
    return plainFetch(input, { ...init, headers });
  };
}
