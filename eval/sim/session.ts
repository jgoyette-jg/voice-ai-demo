/**
 * The simulations and scripts call the desk's /api as an operator would, so they sign in like one:
 * with the desk's own sign-in (docs/decisions.md, 21), as one of the demo accounts. Every later request
 * to the API carries the session; nothing else is touched.
 *
 *   await signInAs('ana')               an operator of the clinic's org
 *   await signInAs('riverside-admin')   an admin of it (publishing packs, secrets)
 */
const API = process.env.API_URL ?? 'http://127.0.0.1:8787';
let token: string | null = null;
const plainFetch = globalThis.fetch;

export async function signInAs(operatorId: string): Promise<void> {
  const res = await plainFetch(`${API}/api/operators/${encodeURIComponent(operatorId)}/sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  if (!res.ok) throw new Error(`could not sign in as ${operatorId}: ${res.status} ${await res.text()}`);
  token = ((await res.json()) as { token: string }).token;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!token || !url.startsWith(`${API}/api/`)) return plainFetch(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
    return plainFetch(input, { ...init, headers });
  };
}
