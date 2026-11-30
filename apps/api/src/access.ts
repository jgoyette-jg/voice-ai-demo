/**
 * Who is asking, and what they may touch (docs/decisions.md, 21).
 *
 * Every /api request resolves to one Principal. Routes read the principal, never headers or cookies,
 * and every query that returns org data filters on the principal's org.
 *
 * There is one identity provider: the desk's own sign-in (`sessionProvider`). Choosing an account issues
 * a signed session cookie. There are no passwords: it identifies, it does not authenticate. For a demo.
 *
 * To switch to Auth0, Descope or another provider later, write one more IdentityProvider whose
 * `resolve` verifies that provider's session and returns the same Principal (our operators table stays
 * the source of truth for org and role), and pass it to buildApp in main.ts instead. Nothing else reads
 * credentials, so nothing else changes.
 *
 * The platform admin is not a principal here: /admin routes keep their own ADMIN_TOKEN.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';

export type Role = 'operator' | 'admin';

export interface Principal {
  operatorId: string;
  orgId: string;
  role: Role;
  /** Which provider vouched for them (today always 'session'). */
  via: string;
}

export class Unauthenticated extends Error {}
export class Forbidden extends Error {}

type Req = { headers: Record<string, string | string[] | undefined> };

/** The seam for swapping identity providers. */
export interface IdentityProvider {
  readonly name: string;
  /** The principal for a request, or null when it carries no credentials. Throws Unauthenticated on bad ones. */
  resolve(req: Req): Promise<Principal | null>;
  /**
   * The desk's own sign-in (choose an account): a session token and how long it lasts. A provider with
   * its own sign-in page leaves this out, and the account picker turns off.
   */
  signIn?(operatorId: string): { token: string; seconds: number };
}

/** Only admins of an org change its configuration. */
export function requireAdmin(p: Principal): void {
  if (p.role !== 'admin') throw new Forbidden('this needs an org admin');
}

/** The account behind an operator id, as the org and role it has now (an account can be disabled or moved). */
async function account(pool: Pick<pg.Pool, 'query'>, operatorId: string): Promise<{ orgId: string; role: Role } | null> {
  const { rows } = await pool.query<{ org_id: string; role: Role; disabled_at: Date | null }>('SELECT org_id, role, disabled_at FROM operators WHERE id = $1', [operatorId]);
  const r = rows[0];
  return r && !r.disabled_at ? { orgId: r.org_id, role: r.role } : null;
}

const cookie = (req: Req, name: string): string | undefined => {
  const raw = req.headers.cookie;
  const header = Array.isArray(raw) ? raw.join(';') : (raw ?? '');
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
};
const bearer = (req: Req): string | undefined => {
  const h = req.headers.authorization;
  const v = Array.isArray(h) ? h[0] : h;
  return v?.startsWith('Bearer ') ? v.slice(7).trim() : undefined;
};

export const SESSION_COOKIE = 'desk_session';
/** A working day. */
export const SESSION_SECONDS = 12 * 3600;

/** The Set-Cookie value for a session: HttpOnly (no page script reads it), SameSite=Strict (no other site sends it). */
export const sessionCookie = (token: string, seconds: number) => `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;

/**
 * Signed sessions: `<payload>.<hmac>`, the payload naming the account and when it expires. The
 * account's org and role are read fresh on every request, so disabling or moving an account takes
 * effect at once. Browsers send it as a cookie; scripts may send it as a bearer token.
 */
export function sessionProvider(pool: Pick<pg.Pool, 'query'>, secret: string) {
  const sign = (payload: string) => createHmac('sha256', secret).update(payload).digest('base64url');
  const issue = (operatorId: string, now = Date.now()) => {
    const payload = Buffer.from(JSON.stringify({ sub: operatorId, exp: Math.floor(now / 1000) + SESSION_SECONDS })).toString('base64url');
    return `${payload}.${sign(payload)}`;
  };
  return {
    name: 'session',
    issue,
    signIn: (operatorId: string) => ({ token: issue(operatorId), seconds: SESSION_SECONDS }),
    async resolve(req: Req): Promise<Principal | null> {
      const token = bearer(req) ?? cookie(req, SESSION_COOKIE);
      if (!token) return null;
      const [payload = '', mac = ''] = token.split('.');
      const expected = Buffer.from(sign(payload));
      const given = Buffer.from(mac);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new Unauthenticated('the session is not valid; sign in again');
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub: string; exp: number };
      if (claims.exp * 1000 < Date.now()) throw new Unauthenticated('the session expired; sign in again');
      const a = await account(pool, claims.sub);
      if (!a) throw new Unauthenticated('this account is disabled or no longer exists');
      return { operatorId: claims.sub, orgId: a.orgId, role: a.role, via: 'session' };
    },
  } satisfies IdentityProvider & { issue(operatorId: string, now?: number): string };
}
