/**
 * Who is asking, and what they may touch (docs/decisions.md, 21).
 *
 * Every /api request resolves to one Principal. Routes read the principal, never headers or cookies,
 * and every query that returns org data filters on the principal's org.
 *
 * Descope is the source of truth for who someone is, which org they belong to, and their role there:
 * - an org is a Descope tenant with the same id (riverside, bayview);
 * - a person is a Descope user, with the role `operator` or `admin` in their tenant;
 * - the browser signs in with a Descope flow, and its SDK keeps the session token in the `DS` cookie,
 *   which the same-origin /api proxy and the live event stream carry; scripts send it as a bearer
 *   (an access key exchanged for a session, eval/sim/session.ts).
 *
 * Our operators table mirrors each person on their first request: billing counts seats from it, and
 * calls name who claimed them. Disabling an account here locks it out even while Descope still vouches.
 *
 * /admin routes (operations, accounts, billing) need the `admin` role and see only that org.
 */
import type { AuthenticationInfo } from '@descope/node-sdk';
import type pg from 'pg';

export type Role = 'operator' | 'admin';

export interface Principal {
  operatorId: string;
  orgId: string;
  role: Role;
  /** Which provider vouched for them: 'descope' (tests use their own). */
  via: string;
}

export class Unauthenticated extends Error {}
export class Forbidden extends Error {}

export type Req = { headers: Record<string, string | string[] | undefined> };

/** Where a principal comes from. One implementation runs (Descope); tests supply their own. */
export interface IdentityProvider {
  readonly name: string;
  /** The principal for a request, or null when it carries no credentials. Throws Unauthenticated on bad ones. */
  resolve(req: Req): Promise<Principal | null>;
}

/** Only admins of an org change its configuration. */
export function requireAdmin(p: Principal): void {
  if (p.role !== 'admin') throw new Forbidden('this needs an org admin');
}

export const cookie = (req: Req, name: string): string | undefined => {
  const raw = req.headers.cookie;
  const header = Array.isArray(raw) ? raw.join(';') : (raw ?? '');
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
};
export const bearer = (req: Req): string | undefined => {
  const h = req.headers.authorization;
  const v = Array.isArray(h) ? h[0] : h;
  return v?.startsWith('Bearer ') ? v.slice(7).trim() : undefined;
};

/** The Descope web SDK's session cookie (sessionTokenViaCookie). */
export const DESCOPE_SESSION_COOKIE = 'DS';

/** The part of the Descope Node SDK this uses; tests pass a stand-in. */
export interface DescopeSessions {
  validateSession(token: string, options?: { audience?: string | string[] }): Promise<AuthenticationInfo>;
}

/**
 * Validates a Descope session token (signature, expiry, audience = the project), then reads the
 * person's tenant and role from it. A person in several tenants signs in to one: the token's current
 * tenant (`dct`, chosen in the flow) decides. A tenant that is not one of our orgs, or a person with no
 * desk role in it, is refused.
 */
export function descopeProvider(pool: Pick<pg.Pool, 'query'>, projectId: string, sessions: DescopeSessions): IdentityProvider {
  return {
    name: 'descope',
    async resolve(req) {
      const token = bearer(req) ?? cookie(req, DESCOPE_SESSION_COOKIE);
      if (!token) return null;
      let info: AuthenticationInfo;
      try {
        info = await sessions.validateSession(token, { audience: projectId });
      } catch {
        throw new Unauthenticated('the session is not valid or has expired; sign in again');
      }
      const t = info.token;
      const subject = t.sub;
      if (!subject) throw new Unauthenticated('the session names no one');
      const tenants = (t.tenants ?? {}) as Record<string, { roles?: string[] }>;
      const ids = Object.keys(tenants);
      const current = typeof t.dct === 'string' && t.dct ? t.dct : ids.length === 1 ? ids[0] : undefined;
      if (!current || !(current in tenants)) {
        throw new Forbidden(ids.length ? 'this account belongs to several orgs: choose one when signing in' : 'this account belongs to no org yet; ask an admin to add it');
      }
      const roles = tenants[current]?.roles ?? [];
      const role: Role | undefined = roles.includes('admin') ? 'admin' : roles.includes('operator') ? 'operator' : undefined;
      if (!role) throw new Forbidden('this account has no desk role (operator or admin) in its org');
      // The person's name, when the project's user JWT template adds a `name` claim ({{user.name}});
      // else their email (in the default template); else, for an access key, its id.
      const claim = (k: string) => (typeof t[k] === 'string' && (t[k] as string).trim() ? (t[k] as string).trim() : undefined);
      const name = claim('name') ?? claim('email') ?? subject;
      return mirror(pool, { operatorId: subject, orgId: current, role, name, via: 'descope' });
    },
  };
}

/**
 * Keeps our operators row in step with what the provider says (org, role, name), and refuses an account
 * disabled here. One statement: it writes only when something changed.
 */
async function mirror(pool: Pick<pg.Pool, 'query'>, p: Principal & { name: string }): Promise<Principal> {
  let rows: Array<{ disabled_at: Date | null }>;
  try {
    ({ rows } = await pool.query<{ disabled_at: Date | null }>(
      `INSERT INTO operators (id, org_id, name, role) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET org_id = excluded.org_id, name = excluded.name, role = excluded.role
         WHERE (operators.org_id, operators.name, operators.role) IS DISTINCT FROM (excluded.org_id, excluded.name, excluded.role)
       RETURNING disabled_at`,
      [p.operatorId, p.orgId, p.name, p.role],
    ));
    if (!rows.length) ({ rows } = await pool.query<{ disabled_at: Date | null }>('SELECT disabled_at FROM operators WHERE id = $1', [p.operatorId]));
  } catch (err) {
    if ((err as { code?: string }).code === '23503') throw new Forbidden(`the org ${p.orgId} is not set up on the desk`);
    throw err;
  }
  if (rows[0]?.disabled_at) throw new Forbidden('this account is disabled on the desk');
  return { operatorId: p.operatorId, orgId: p.orgId, role: p.role, via: p.via };
}
