/**
 * Billing and operator-account routes. Under /admin (an org admin, checked by buildApp's hook): usage,
 * statements, prices, the ledger export, accounts, and the live usage stream, each for the admin's own
 * org only. Under /api: who is signed in.
 */
import { CODES, ITEM_CODES, periodOf } from '@desk/domain';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { Forbidden, type Principal } from './access.ts';
import { type Billing, OperatorNotFound, type UsageEvent } from './billing.ts';
import type { Bus } from './shared.ts';
import type { OrgScope } from './store.ts';

const OrgParam = z.object({ org: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/) });
const Period = z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() });
/** Our own ids are lower case; Descope user ids (the mirror, access.ts) are mixed case. */
const OperatorId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'letters, digits, dots, dashes');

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
  access: { principalOf: (req: object) => Principal | undefined; scopeOf?: (req: object) => OrgScope } = { principalOf: () => undefined },
): void {
  const scopeOf = access.scopeOf ?? (() => 'all' as const);
  /** The :org a request names, refused unless it is the admin's own org. */
  const orgOf = (req: { params: unknown }): string => {
    const org = OrgParam.parse(req.params).org;
    const scope = scopeOf(req);
    if (scope !== 'all' && scope !== org) throw new Forbidden('that org is not yours');
    return org;
  };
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

  // ---- Who is asking. Signing in and out happen in the browser with Descope (access.ts); this only
  // says who the request is. ----
  app.get('/api/me', async (req, reply) => {
    const p = access.principalOf(req);
    if (!p) return reply.code(404).send({ error: 'no principal: this API runs without an identity provider' });
    const o = await b().operator(p.operatorId);
    return { operatorId: p.operatorId, name: o.name, orgId: p.orgId, role: p.role, via: p.via };
  });
  app.get('/admin/operators', async (req) => {
    const scope = scopeOf(req);
    return b().operators(scope === 'all' ? undefined : scope);
  });
  // People and their roles are managed in Descope; accounts appear here on first sign-in (access.ts).
  // Disabling one locks it out of the desk even while Descope still vouches for it.
  app.patch('/admin/operators/:id', async (req, reply) => {
    const id = OperatorId.parse((req.params as { id: string }).id);
    const { disabled } = z.object({ disabled: z.boolean() }).parse(req.body);
    return notFound(reply, async () => {
      const scope = scopeOf(req);
      // Someone in another org reads as not found, so ids are not probed across orgs.
      if (scope !== 'all' && (await b().operator(id)).orgId !== scope) throw new OperatorNotFound(id);
      if (access.principalOf(req)?.operatorId === id && disabled) throw new Forbidden('you cannot disable your own account');
      return b().setDisabled(id, disabled, now());
    });
  });
  // ---- Billing ----
  app.get('/admin/billing/items', async () => ITEM_CODES);
  app.get('/admin/billing/orgs', async (req) => {
    const scope = scopeOf(req);
    const orgs = await b().orgs();
    return scope === 'all' ? orgs : orgs.filter((o) => o.id === scope);
  });
  app.get('/admin/billing/orgs/:org/statement', async (req) => {
    const org = orgOf(req);
    const { period } = Period.parse(req.query);
    return b().statement(org, period ?? periodOf(now()));
  });
  app.get('/admin/billing/orgs/:org/usage', async (req) => {
    const org = orgOf(req);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) }).parse(req.query);
    return b().recent(org, limit);
  });
  app.get('/admin/billing/orgs/:org/prices', async (req) => {
    const org = orgOf(req);
    const at = now();
    return { current: await b().currentPrices(org, at), history: await b().prices(org) };
  });
  app.put('/admin/billing/orgs/:org/prices/:code', async (req) => {
    const org = orgOf(req);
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
    const org = orgOf(req);
    const period = Period.parse(req.query).period ?? periodOf(now());
    const rows = await b().ledger(org, period);
    const head = ['event_id', 'occurred_at', 'item_code', 'quantity', 'call_id', 'operator_id', 'pack_id', 'price_id', 'detail'];
    const body = rows.map((r) => [r.eventId, r.occurredAt, r.code, r.quantity, r.callId, r.operatorId, r.packId, r.priceId, r.detail].map(cell).join(','));
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="usage-${org}-${period}.csv"`)
      .send([head.join(','), ...body].join('\n') + '\n');
  });

  // Live usage, as it is recorded, for one org: server-sent events.
  app.get('/admin/billing/orgs/:org/stream', async (req, reply) => {
    const org = orgOf(req);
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
