/**
 * Who is asking, and what they may touch (docs/decisions.md, 21).
 *
 * Every /api request resolves to one Principal. Routes read the principal, never headers or cookies,
 * and every query that returns org data filters on the principal's org. Where the principal comes from
 * is a pluggable IdentityProvider:
 *
 * - `session` (default): the desk's own sign-in. Choosing an account issues a signed session cookie.
 *   There are no passwords: it identifies, it does not authenticate. For a demo.
 * - `oidc`: an access token from any OpenID Connect issuer (Auth0, Descope, Okta, Entra), verified
 *   against the issuer's published keys. The token's subject maps to one of our operator accounts
 *   (operator_identities), and its org claim must name that account's org (orgs.external_id). Turning
 *   it on is configuration: AUTH_PROVIDER=oidc, OIDC_ISSUER, OIDC_AUDIENCE, and the claim names.
 *
 * The platform admin is not a principal here: /admin routes keep their own ADMIN_TOKEN.
 */
import { createHmac, createPublicKey, timingSafeEqual, verify as verifySignature, type JsonWebKey as NodeJwk } from 'node:crypto';
import type pg from 'pg';

export type Role = 'operator' | 'admin';

export interface Principal {
  operatorId: string;
  orgId: string;
  role: Role;
  /** Which provider vouched for them, for the audit and for screens ('session', or the OIDC issuer). */
  via: string;
}

export class Unauthenticated extends Error {}
export class Forbidden extends Error {}

export interface IdentityProvider {
  readonly name: string;
  /** The principal for a request, or null when it carries no credentials. Throws Unauthenticated on bad ones. */
  resolve(req: { headers: Record<string, string | string[] | undefined> }): Promise<Principal | null>;
  /** Whether the desk's own sign-in (choose an account) is on. Off when a real provider signs people in. */
  readonly localSignIn: boolean;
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

const cookie = (req: { headers: Record<string, string | string[] | undefined> }, name: string): string | undefined => {
  const raw = req.headers.cookie;
  const header = Array.isArray(raw) ? raw.join(';') : (raw ?? '');
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
};
const bearer = (req: { headers: Record<string, string | string[] | undefined> }): string | undefined => {
  const h = req.headers.authorization;
  const v = Array.isArray(h) ? h[0] : h;
  return v?.startsWith('Bearer ') ? v.slice(7).trim() : undefined;
};

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

// ---- The desk's own sign-in --------------------------------------------------------------------

export const SESSION_COOKIE = 'desk_session';
const SESSION_HOURS = 12;

/**
 * Signed sessions: `<payload>.<hmac>`, the payload naming the account and when it expires. The account's
 * org and role are read fresh on every request, so disabling or moving an account takes effect at once.
 */
export function sessionProvider(pool: Pick<pg.Pool, 'query'>, secret: string): IdentityProvider & { issue(operatorId: string, now?: number): string } {
  const sign = (payload: string) => createHmac('sha256', secret).update(payload).digest('base64url');
  return {
    name: 'session',
    localSignIn: true,
    issue(operatorId, now = Date.now()) {
      const payload = b64url(JSON.stringify({ sub: operatorId, exp: Math.floor(now / 1000) + SESSION_HOURS * 3600 }));
      return `${payload}.${sign(payload)}`;
    },
    async resolve(req) {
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
  };
}

// ---- Any OpenID Connect issuer (Auth0, Descope, ...) ------------------------------------------------

export interface OidcConfig {
  issuer: string;
  audience: string;
  /** The claim naming the org or tenant: Auth0 sends `org_id`; Descope can send a tenant claim (`dct`, or one you configure). */
  orgClaim: string;
  /** Where the issuer publishes its signing keys. Default: discovered from /.well-known/openid-configuration. */
  jwksUri?: string;
  /** For tests: fetch replacement. */
  fetch?: typeof fetch;
  now?: () => number;
}

export function oidcConfigFromEnv(env: NodeJS.ProcessEnv): OidcConfig {
  const issuer = env.OIDC_ISSUER;
  const audience = env.OIDC_AUDIENCE;
  if (!issuer || !audience) throw new Error('AUTH_PROVIDER=oidc needs OIDC_ISSUER and OIDC_AUDIENCE');
  return { issuer, audience, orgClaim: env.OIDC_ORG_CLAIM ?? 'org_id', ...(env.OIDC_JWKS_URI ? { jwksUri: env.OIDC_JWKS_URI } : {}) };
}

/**
 * Verifies an RS256 or ES256 access token: signature by a key the issuer publishes, issuer, audience,
 * expiry. Then maps the subject to an operator account and checks the token's org is the account's.
 * Keys are cached and refetched when a token names one not seen yet (key rotation).
 */
export function oidcProvider(pool: Pick<pg.Pool, 'query'>, config: OidcConfig): IdentityProvider {
  const get = config.fetch ?? fetch;
  const now = config.now ?? Date.now;
  let keys = new Map<string, NodeJwk>();
  let fetchedAt = 0;
  const loadKeys = async () => {
    let uri = config.jwksUri;
    if (!uri) {
      const disc = (await (await get(`${config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`)).json()) as { jwks_uri: string };
      uri = disc.jwks_uri;
    }
    const jwks = (await (await get(uri)).json()) as { keys: Array<NodeJwk & { kid?: string }> };
    keys = new Map(jwks.keys.filter((k) => k.kid).map((k) => [k.kid!, k]));
    fetchedAt = now();
  };
  return {
    name: config.issuer,
    localSignIn: false,
    async resolve(req) {
      const token = bearer(req);
      if (!token) return null;
      const [h = '', p = '', s = ''] = token.split('.');
      let header: { alg?: string; kid?: string };
      let claims: Record<string, unknown>;
      try {
        header = JSON.parse(Buffer.from(h, 'base64url').toString());
        claims = JSON.parse(Buffer.from(p, 'base64url').toString());
      } catch {
        throw new Unauthenticated('not a token');
      }
      if (header.alg !== 'RS256' && header.alg !== 'ES256') throw new Unauthenticated(`unsupported token algorithm ${header.alg}`);
      if (!header.kid) throw new Unauthenticated('the token names no key');
      // A key not seen yet: the issuer may have rotated keys. Refetch, at most once a minute.
      if (!keys.has(header.kid) && now() - fetchedAt > 60_000) await loadKeys();
      const jwk = keys.get(header.kid);
      if (!jwk) throw new Unauthenticated('the token was not signed by the issuer');
      const ok = verifySignature(
        header.alg === 'RS256' ? 'RSA-SHA256' : 'SHA256',
        Buffer.from(`${h}.${p}`),
        header.alg === 'ES256' ? { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' } : createPublicKey({ key: jwk, format: 'jwk' }),
        Buffer.from(s, 'base64url'),
      );
      if (!ok) throw new Unauthenticated('the token signature does not verify');
      const seconds = now() / 1000;
      if (claims.iss !== config.issuer) throw new Unauthenticated('the token is from another issuer');
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!aud.includes(config.audience)) throw new Unauthenticated('the token is for another audience');
      if (typeof claims.exp !== 'number' || claims.exp < seconds - 30) throw new Unauthenticated('the token expired');
      if (typeof claims.nbf === 'number' && claims.nbf > seconds + 30) throw new Unauthenticated('the token is not valid yet');
      const subject = String(claims.sub ?? '');
      const { rows } = await pool.query<{ operator_id: string; external_id: string | null }>(
        `SELECT i.operator_id, o.external_id FROM operator_identities i JOIN operators a ON a.id = i.operator_id JOIN orgs o ON o.id = a.org_id
          WHERE i.issuer = $1 AND i.subject = $2`,
        [config.issuer, subject],
      );
      const mapped = rows[0];
      if (!mapped) throw new Forbidden('this person has no operator account on the desk yet');
      const a = await account(pool, mapped.operator_id);
      if (!a) throw new Forbidden('this operator account is disabled');
      // The provider's org must be the account's org: a token for one tenant never opens another's data.
      const tokenOrg = claims[config.orgClaim];
      if (mapped.external_id && tokenOrg !== mapped.external_id) throw new Forbidden("the token's org is not this account's org");
      return { operatorId: mapped.operator_id, orgId: a.orgId, role: a.role, via: config.issuer };
    },
  };
}

/** The provider for this deployment: AUTH_PROVIDER=session (default) or oidc. */
export function identityProviderFromEnv(pool: Pick<pg.Pool, 'query'>, env: NodeJS.ProcessEnv, sessionSecret: string): IdentityProvider {
  return env.AUTH_PROVIDER === 'oidc' ? oidcProvider(pool, oidcConfigFromEnv(env)) : sessionProvider(pool, sessionSecret);
}
