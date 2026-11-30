/**
 * Billing and operator-account routes. Under /admin (ADMIN_TOKEN, checked by buildApp's hook): usage,
 * statements, prices, the ledger export, accounts, and the live usage stream. Under /api: the list of
 * accounts to sign in as, and signing in, which makes an operator an active seat for the month.
 */
import { CODES, ITEM_CODES, periodOf } from '@desk/domain';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { Forbidden, type IdentityProvider, type Principal, type SessionIssuer, sessionCookie, Unauthenticated } from './access.ts';
import { type Billing, OperatorNotFound, type UsageEvent } from './billing.ts';
import type { Bus } from './shared.ts';

const OrgParam = z.object({ org: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/) });
const Period = z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() });
const OperatorId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'lower case letters, digits, dots, dashes');

/** A value safe in a CSV cell: quoted when needed, and never read as a formula by a spreadsheet. */
const cell = (v: unknown) => {
  let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function billingRoutes(
  app: FastifyInstance,
  billing: Billing | undefined,
  feed: Bus<UsageEvent[]> | undefined,
  now: () => Date,
  access: {
    /** The desk's own sign-in (choose an account), when it is on. */
    localSignIn?: SessionIssuer | undefined;
    /** Sessions and token exchange, with an external provider. */
    identity?: IdentityProvider | undefined;
    principalOf: (req: object) => Principal | undefined;
  } = { principalOf: () => undefined },
): void {
  const b = () => {
    if (!billing) throw new Error('billing is not configured');
    return billing;
  };
  const notFound = async (reply: FastifyReply, run: () => Promise<unknown>) => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof OperatorNotFound) return reply.code(404).send({ error: `no such operator: ${err.message}` });
      throw err;
    }
  };

  // ---- Signing in. With the desk's own sign-in, anyone may see whom to sign in as (names only) and
  // choose an account; with a real identity provider (Auth0, Descope) both are off and the provider's
  // token is the sign-in. Either way, GET /api/me says who the request is, and the first request of a
  // month that names an account counts its active seat. ----
  const signInOff = { error: 'sign-in is handled by the identity provider' };
  app.get('/api/operators', async (_req, reply) =>
    access.localSignIn ? (await b().operators()).filter((o) => !o.disabledAt).map(({ id, name, orgId }) => ({ id, name, orgId })) : reply.code(404).send(signInOff),
  );
  app.post('/api/operators/:id/sign-in', async (req, reply) => {
    if (!access.localSignIn) return reply.code(404).send(signInOff);
    const id = OperatorId.parse((req.params as { id: string }).id);
    return notFound(reply, async () => {
      const o = await b().operator(id);
      if (o.disabledAt) return reply.code(403).send({ error: 'this account is disabled' });
      await b().activeSeat(id, now(), 'sign-in');
      const token = access.localSignIn!.issue(id);
      void reply.header('set-cookie', sessionCookie(token, access.localSignIn!.seconds));
      return { id: o.id, name: o.name, orgId: o.orgId, role: o.role, token };
    });
  });
  // An external provider's token, exchanged once for a desk session cookie: the browser keeps no token
  // in script memory after this, and the live event stream (EventSource, cookies only) works unchanged.
  // Call again with a fresh provider token to renew before the session ends.
  app.post('/api/auth/exchange', async (req, reply) => {
    const identity = access.identity;
    if (!identity?.exchange || !identity.sessions) return reply.code(404).send({ error: 'there is no identity provider to exchange a token with' });
    try {
      const p = await identity.exchange(req);
      if (!p) return reply.code(401).send({ error: "send the provider's access token as Authorization: Bearer" });
      const token = identity.sessions.issue(p.operatorId, p.via);
      void reply.header('set-cookie', sessionCookie(token, identity.sessions.seconds));
      await b().activeSeat(p.operatorId, now(), 'sign-in');
      return { operatorId: p.operatorId, orgId: p.orgId, role: p.role, via: p.via, expiresIn: identity.sessions.seconds };
    } catch (err) {
      if (err instanceof Unauthenticated) return reply.code(401).send({ error: err.message });
      if (err instanceof Forbidden) return reply.code(403).send({ error: err.message });
      throw err;
    }
  });
  app.post('/api/auth/sign-out', async (_req, reply) => {
    void reply.header('set-cookie', sessionCookie('', 0));
    return { ok: true };
  });
  app.get('/api/me', async (req, reply) => {
    const p = access.principalOf(req);
    if (!p) return reply.code(404).send({ error: 'no principal: this API runs without an identity provider' });
    const o = await b().operator(p.operatorId);
    return { operatorId: p.operatorId, name: o.name, orgId: p.orgId, role: p.role, via: p.via };
  });
  app.get('/admin/operators', async () => b().operators());
  app.post('/admin/operators', async (req, reply) => {
    const o = z.object({ id: OperatorId, orgId: OrgParam.shape.org, name: z.string().min(1).max(80) }).parse(req.body);
    try {
      return await b().addOperator(o, now());
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return reply.code(409).send({ error: `an account ${o.id} already exists` });
      if ((err as { code?: string }).code === '23503') return reply.code(422).send({ error: `no such org: ${o.orgId}` });
      throw err;
    }
  });
  app.patch('/admin/operators/:id', async (req, reply) => {
    const id = OperatorId.parse((req.params as { id: string }).id);
    const { disabled, role } = z.object({ disabled: z.boolean().optional(), role: z.enum(['operator', 'admin']).optional() }).parse(req.body);
    return notFound(reply, async () => {
      if (role) await b().setRole(id, role);
      return disabled === undefined ? b().operator(id) : b().setDisabled(id, disabled, now());
    });
  });
  // For an identity provider: which provider identity is which account, and which provider org is which of ours.
  app.put('/admin/operators/:id/identities', async (req, reply) => {
    const id = OperatorId.parse((req.params as { id: string }).id);
    const { issuer, subject } = z.object({ issuer: z.string().url(), subject: z.string().min(1).max(255) }).parse(req.body);
    return notFound(reply, async () => (await b().linkIdentity(id, issuer, subject), { ok: true }));
  });
  app.patch('/admin/orgs/:org', async (req) => {
    const { org } = OrgParam.parse(req.params);
    const { externalId } = z.object({ externalId: z.string().min(1).max(255).nullable() }).parse(req.body);
    await b().setExternalId(org, externalId);
    return { ok: true };
  });

  // ---- Billing ----
  app.get('/admin/billing/items', async () => ITEM_CODES);
  app.get('/admin/billing/orgs', async () => b().orgs());
  app.get('/admin/billing/orgs/:org/statement', async (req) => {
    const { org } = OrgParam.parse(req.params);
    const { period } = Period.parse(req.query);
    return b().statement(org, period ?? periodOf(now()));
  });
  app.get('/admin/billing/orgs/:org/usage', async (req) => {
    const { org } = OrgParam.parse(req.params);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) }).parse(req.query);
    return b().recent(org, limit);
  });
  app.get('/admin/billing/orgs/:org/prices', async (req) => {
    const { org } = OrgParam.parse(req.params);
    const at = now();
    return { current: await b().currentPrices(org, at), history: await b().prices(org) };
  });
  app.put('/admin/billing/orgs/:org/prices/:code', async (req) => {
    const { org } = OrgParam.parse(req.params);
    const { code } = z.object({ code: z.enum(CODES as [string, ...string[]]) }).parse(req.params);
    const p = z
      .object({
        unitMicros: z.number().int().min(0).max(1_000_000_000_000),
        per: z.number().positive().max(1_000_000),
        rounding: z.enum(['exact', 'call']),
        note: z.string().max(200).optional(),
      })
      .parse(req.body);
    await b().setPrice(org, { code, ...p }, now());
    return { ok: true };
  });
  app.get('/admin/billing/orgs/:org/ledger.csv', async (req, reply) => {
    const { org } = OrgParam.parse(req.params);
    const period = Period.parse(req.query).period ?? periodOf(now());
    const rows = await b().ledger(org, period);
    const head = ['event_id', 'occurred_at', 'item_code', 'quantity', 'call_id', 'operator_id', 'pack_id', 'price_id', 'detail'];
    const body = rows.map((r) => [r.eventId, r.occurredAt, r.code, r.quantity, r.callId, r.operatorId, r.packId, r.priceId, r.detail].map(cell).join(','));
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="usage-${org}-${period}.csv"`)
      .send([head.join(','), ...body].join('\n') + '\n');
  });

  // Live usage, as it is recorded, for one org: server-sent events over a fetch (the admin token is a
  // header, which EventSource cannot send).
  app.get('/admin/billing/orgs/:org/stream', async (req, reply) => {
    const { org } = OrgParam.parse(req.params);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': connected\n\n');
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
    const stop = feed
      ? await feed.subscribe((events) => {
          for (const e of events) if (e.orgId === org) res.write(`event: usage\ndata: ${JSON.stringify(e)}\n\n`);
        })
      : async () => {};
    req.raw.on('close', () => {
      clearInterval(keepAlive);
      void stop();
    });
  });
}
