import { timingSafeEqual } from 'node:crypto';
import { CALL_STATES, CallEvent, HELD_BY_ANOTHER, type Lang, LANGS } from '@desk/domain';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { z } from 'zod';
import { Forbidden, type IdentityProvider, type Principal, requireAdmin, Unauthenticated } from './access.ts';
import { type DeskConfig, deskConfig, health, preflight } from './admin.ts';
import type { OrgScope } from './store.ts';
import type { UsageEvent } from './billing.ts';
import type { Bus } from './shared.ts';
import { billingRoutes } from './billingRoutes.ts';
import { BadCursor, type CallSummary, type Desk } from './desk.ts';
import { InferenceReport, type InferenceStatus, memoryInference } from './inference.ts';
import { DIAL_OUTCOMES } from './outbound.ts';
import { PackConflict, PackInvalid, PackNotEnabled, PackNotFound } from './packs.ts';
import { SECRET_NAME, SecretNotFound, SecretPrecondition, SecretsUnavailable, type SetMode } from './secrets.ts';
import { CallNotFound } from './store.ts';

const OperatorBody = z.object({ operatorId: z.string().regex(/^[\w.-]{1,64}$/) });
const Id = z.object({ id: z.uuid() });
const Register = z.object({
  room: z.string().min(1).max(200),
  direction: z.enum(['inbound', 'outbound']).default('inbound'),
  /** Our number the caller dialed: it picks the call's pack. Used for that, never stored or logged. */
  dialed: z.string().regex(/^\+?\d{7,15}$/).optional(),
});
const ToolCallBody = z.object({
  tool: z.string().max(64),
  argNames: z.array(z.string().max(64)).max(20),
  ok: z.boolean(),
  reason: z.string().max(300).optional(),
  durationMs: z.number().min(0),
});
const Stages = z.object({ direction: z.string().max(32) }).catchall(z.number().min(0).max(120_000));
const TranscriptLine = z.object({
  captionId: z.string().min(1).max(40),
  // 'ai': the AI intake's own turns (caption id `intake:<n>`).
  speaker: z.enum(['caller', 'operator', 'ai']),
  kind: z.enum(['source', 'translation', 'blocked', 'flag']),
  language: z.string().max(16),
  text: z.string().max(4000),
  voice: z.number().int().min(0).max(100).optional(),
});
const Beat = z.object({ role: z.enum(['interpreter', 'intake']), attempt: z.number().int().min(0).default(0), workerId: z.string().max(100).optional() });
// Workers supply the event id (so retries deduplicate); the API supplies the time.
const WorkerEvent = z.object({ eventId: z.string().min(1).max(200) }).passthrough();
/** A call id in a read route: anything that is not a uuid is a call that does not exist. */
const ReadId = z.object({ id: z.string() }).transform(({ id }, ctx) => {
  if (!z.uuid().safeParse(id).success) {
    ctx.addIssue({ code: 'custom', message: 'no such call' });
    return z.NEVER;
  }
  return id;
});

/** Empty query values (`?state=`) mean "no filter". */
const blank = (v: unknown) => (v === '' ? undefined : v);
const History = z.object({
  include: z.preprocess(blank, z.enum(['ended', 'open']).optional()),
  state: z.preprocess(blank, z.enum(CALL_STATES).optional()),
  direction: z.preprocess(blank, z.enum(['inbound', 'outbound']).optional()),
  operatorId: z.preprocess(blank, z.string().max(64).optional()),
  endReason: z.preprocess(blank, z.string().max(200).optional()),
  packId: z.preprocess(blank, z.string().regex(/^[a-z][a-z0-9-]{1,40}$/).optional()),
  // "3", or "clinic@3" / "clinic:3" to name the pack too.
  packVersion: z.preprocess(blank, z.string().regex(/^(?:[a-z][a-z0-9-]{1,40}[@:])?\d{1,6}$/).optional()),
  from: z.preprocess(blank, z.coerce.date().optional()),
  to: z.preprocess(blank, z.coerce.date().optional()),
  cursor: z.preprocess(blank, z.string().max(500).optional()),
  limit: z.preprocess(blank, z.coerce.number().int().min(1).max(200).optional()),
});

export interface AppOptions {
  /** Defaults to process.env. Read for GET /api/config and the admin routes; nothing secret is returned. */
  env?: NodeJS.ProcessEnv;
  /** Overrides what GET /api/config reports (tests). */
  config?: DeskConfig;
  /** Whether models answer, as workers and preflight report it. Defaults to in-memory. */
  inference?: InferenceStatus;
  /** Usage events as they are recorded, from every API instance: the live billing view. */
  usageFeed?: Bus<UsageEvent[]>;
  /**
   * Who is asking (access.ts). Required to serve /api: every operator route is scoped to the
   * principal's org. Only tests may leave it out, and then every request sees every org.
   */
  identity?: IdentityProvider;
}

/** The routes anyone may call: liveness, and what the deployment can do (the sign-in page reads it). */
const PUBLIC_API = new Set(['/api/health', '/api/config']);

/**
 * Operator routes have no authentication: this runs on one machine for a demo, with synthetic data.
 * Worker routes need the shared INTERNAL_TOKEN.
 */
export function buildApp(desk: Desk, internalToken: string, options: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  const secret = Buffer.from(internalToken);
  const env = options.env ?? process.env;
  const same = (given: unknown, expected: Buffer) => {
    const g = Buffer.from(String(given ?? ''));
    return g.length === expected.length && timingSafeEqual(g, expected);
  };

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) {
      if (err.issues.some((i) => i.message === 'no such call')) return reply.code(404).send({ error: 'no such call' });
      return reply.code(400).send({ error: 'invalid request', issues: err.issues });
    }
    if (err instanceof CallNotFound) return reply.code(404).send({ error: 'no such call' });
    if (err instanceof BadCursor) return reply.code(400).send({ error: 'invalid cursor' });
    if (err instanceof Forbidden) return reply.code(403).send({ error: err.message });
    console.error(err);
    return reply.code(500).send({ error: 'internal error' });
  });

  // Decide on the matched route pattern, never the raw URL: the router percent-decodes the path, so
  // `/%61dmin/health` reaches `/admin/health`. With no matched route (a 404), use the decoded path.
  const pathOf = (req: { routeOptions: { url?: string | undefined }; url: string }): string => {
    const route = req.routeOptions.url;
    if (route) return route;
    const raw = req.url.split('?')[0] ?? '';
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  };

  if (!options.identity && !process.env.VITEST) throw new Error('buildApp needs an identity provider: /api is scoped per org');
  const identity = options.identity;
  const principals = new WeakMap<object, Principal>();
  /** The org a request may see; 'all' only in tests without an identity provider. */
  const scopeOf = (req: object): OrgScope => principals.get(req)?.orgId ?? 'all';
  const principalOf = (req: object): Principal | undefined => principals.get(req);
  /** Only an org's admins change its configuration. Tests without identity act as one. */
  const adminOnly = (req: object) => {
    const p = principals.get(req);
    if (p) requireAdmin(p);
  };

  // An account's first request of a month makes it an active seat (billing.ts; idempotent per month).
  // Remembered here so the ledger is asked once per account and month per API instance.
  const seated = new Set<string>();
  const countSeat = async (operatorId: string) => {
    const now = new Date();
    const key = `${operatorId}:${now.toISOString().slice(0, 7)}`;
    if (!desk.billing || seated.has(key)) return;
    await desk.billing.activeSeat(operatorId, now, 'sign-in');
    seated.add(key);
  };

  app.addHook('onRequest', async (req, reply) => {
    const path = pathOf(req);
    const adminPath = path.startsWith('/admin/') || path === '/admin';
    // /admin (operations, accounts, billing) takes the same sign-in as /api, and an org admin.
    if (identity && ((path.startsWith('/api/') && !PUBLIC_API.has(path)) || adminPath)) {
      try {
        const p = await identity.resolve(req);
        if (!p) return reply.code(401).send({ error: 'sign in first' });
        if (adminPath) requireAdmin(p);
        principals.set(req, p);
        await countSeat(p.operatorId);
      } catch (err) {
        if (err instanceof Unauthenticated) return reply.code(401).send({ error: err.message });
        if (err instanceof Forbidden) return reply.code(403).send({ error: err.message });
        throw err;
      }
      return;
    }
    if (!path.startsWith('/internal/') && path !== '/internal') return;
    if (!same(req.headers['x-internal-token'], secret)) return reply.code(401).send({ error: 'unauthorized' });
  });

  app.get('/api/health', async () => ({ ok: true }));

  // What this deployment can do, so screens show a feature only when it exists. Non-secret values only.
  const inference = options.inference ?? memoryInference();
  // Operators have no admin token, so whether models answer is public here: a call that cannot be
  // interpreted must be visible on the call screen, not only on the Health page.
  app.get('/api/config', async () => ({
    ...(options.config ?? deskConfig(env, { outboundConfigured: desk.outboundConfigured, secretsStoreReady: desk.secrets?.ready ?? false })),
    inference: await inference.get().catch(() => null),
  }));
  // Workers when a model refuses for credits or quota; `pnpm preflight` with what its probe saw.
  app.post('/internal/inference', async (req) => {
    const report = InferenceReport.parse(req.body);
    await inference.report(report);
    if (report.status === 'credits_exhausted') console.log(`inference: models refused for credits (reported by ${report.source})`);
    return { ok: true };
  });

  // No query: the open calls, as an array (the queue). Any query: a page of history, `{ calls, nextCursor }`.
  app.get('/api/calls', async (req) => {
    const raw = (req.query ?? {}) as Record<string, unknown>;
    if (!Object.keys(raw).length) return desk.open(scopeOf(req));
    const q = History.parse(raw);
    const pin = q.packVersion?.match(/^(?:([a-z][a-z0-9-]{1,40})[@:])?(\d+)$/);
    const packId = pin?.[1] ?? q.packId;
    return desk.history({
      org: scopeOf(req),
      includeEnded: q.include === 'ended',
      ...(q.state ? { state: q.state } : {}),
      ...(q.direction ? { direction: q.direction } : {}),
      ...(q.operatorId ? { operatorId: q.operatorId } : {}),
      ...(q.endReason ? { endReason: q.endReason } : {}),
      ...(packId ? { packId } : {}),
      ...(pin ? { packVersion: Number(pin[2]) } : {}),
      ...(q.from ? { from: q.from } : {}),
      ...(q.to ? { to: q.to } : {}),
      ...(q.cursor ? { cursor: q.cursor } : {}),
      ...(q.limit ? { limit: q.limit } : {}),
    });
  });
  app.get('/api/calls/:id', async (req) => desk.call(ReadId.parse(req.params), scopeOf(req)));
  app.get('/api/calls/:id/events', async (req) => {
    const { detail } = z.object({ detail: z.enum(['0', '1']).optional() }).parse(req.query);
    return desk.events(ReadId.parse(req.params), detail === '1', scopeOf(req));
  });
  app.get('/api/calls/:id/tool-calls', async (req) => desk.toolCalls(ReadId.parse(req.params), scopeOf(req)));
  app.get('/api/calls/:id/stages', async (req) => desk.stages(ReadId.parse(req.params), scopeOf(req)));
  // Transcripts hold health details: every read is logged with who asked; only an admin deletes one or
  // reads the log (migrations/017_transcript_retention.sql).
  const actorOf = (req: object) => principalOf(req)?.operatorId ?? 'internal';
  app.get('/api/calls/:id/transcript', async (req) => desk.transcript(ReadId.parse(req.params), scopeOf(req), actorOf(req)));
  app.delete('/api/calls/:id/transcript', async (req) => (adminOnly(req), desk.deleteTranscript(ReadId.parse(req.params), scopeOf(req), actorOf(req))));
  app.get('/api/calls/:id/transcript/access', async (req) => (adminOnly(req), desk.transcriptAccess(ReadId.parse(req.params), scopeOf(req))));
  // How long the org keeps an ended call's transcript.
  app.get('/api/retention', async (req, reply) => {
    const org = principalOf(req)?.orgId;
    if (!org) return reply.code(400).send({ error: 'retention is per org: sign in to one' });
    return { transcriptDays: await desk.retentionDays(org) };
  });
  app.put('/api/retention', async (req, reply) => {
    adminOnly(req);
    const org = principalOf(req)?.orgId;
    if (!org) return reply.code(400).send({ error: 'retention is per org: sign in to one' });
    const { transcriptDays } = z.object({ transcriptDays: z.number().int().min(1).max(3650) }).parse(req.body);
    await desk.setRetentionDays(org, transcriptDays);
    return { transcriptDays };
  });

  // Callback requests for staff: the phone's last four digits only, never the number.
  app.get('/api/callbacks', async (req) => {
    const { status } = z.object({ status: z.preprocess(blank, z.enum(['open', 'done']).optional()) }).parse(req.query);
    return desk.callbacks(status, scopeOf(req));
  });
  app.patch('/api/callbacks/:seq', async (req, reply) => {
    const { seq } = z.object({ seq: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }).parse(req.params);
    const { status } = z.object({ status: z.enum(['open', 'done']) }).parse(req.body);
    return (await desk.markCallback(seq, status, scopeOf(req))) ?? reply.code(404).send({ error: 'no such callback request' });
  });

  // Live updates: one snapshot, then every change. The browser reconnects on its own.
  app.get('/api/events', async (req, reply: FastifyReply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    // The id orders updates: a summary with a lower version than one already seen is stale.
    const write = (call: CallSummary) => res.write(`id: ${call.id}:${call.version}\nevent: call\ndata: ${JSON.stringify(call)}\n\n`);
    // Changes that arrive while the snapshot is read wait for it, so the browser always gets the snapshot
    // first; then only those newer than the snapshot's copy of the call are sent.
    const scope = scopeOf(req);
    let buffered: CallSummary[] | null = [];
    const onCall = (call: CallSummary) => {
      if (scope !== 'all' && call.orgId !== scope) return; // another org's call: never sent
      if (buffered) buffered.push(call);
      else write(call);
    };
    desk.changes.on('call', onCall);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(keepAlive);
      desk.changes.off('call', onCall);
    });
    const snapshot = await desk.open(scope);
    send('snapshot', snapshot);
    const inSnapshot = new Map(snapshot.map((c) => [c.id, c.version]));
    const pending = buffered;
    buffered = null;
    for (const call of pending) {
      const seen = inSnapshot.get(call.id);
      if (seen === undefined || call.version > seen) write(call);
    }
  });

  /** Who acts on a call: the signed-in operator. The body's operatorId is only read in tests without identity. */
  const actingAs = (req: { body: unknown }): string => principalOf(req)?.operatorId ?? OperatorBody.parse(req.body).operatorId;

  app.post('/api/calls/:id/claim', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const result = await desk.claim(id, actingAs(req), scopeOf(req));
    return result.status === 'ok' ? result : reply.code(409).send(result);
  });

  // In person (docs/in-person.md): a tablet opens a session in the patient's language and joins with the
  // token it gets back. The signed-in staff member holds the session, as an operator holds a call.
  const InPersonBody = z.object({
    language: z.enum(LANGS as [Lang, ...Lang[]]),
    packId: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/).optional(),
  });
  app.post('/api/in-person', async (req, reply) =>
    packErrors(reply, async () => {
      const body = InPersonBody.parse(req.body);
      const result = await desk.startInPerson(actingAs(req), body, scopeOf(req));
      return result.status === 'ok' ? result : reply.code(409).send(result);
    }),
  );

  app.post('/api/calls/:id/release', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const result = await desk.release(id, actingAs(req), scopeOf(req));
    return result.status === 'rejected' ? reply.code(409).send({ error: result.reason }) : { ok: true };
  });

  app.post('/api/calls/:id/hangup', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const result = await desk.hangup(id, 'operator', actingAs(req), scopeOf(req));
    // Ending a call that has already ended is fine; ending another operator's is not.
    if (result.status === 'rejected' && result.reason === HELD_BY_ANOTHER) return reply.code(409).send({ error: HELD_BY_ANOTHER });
    return { ok: true };
  });

  app.post('/internal/calls', async (req) => {
    const { room, direction, dialed } = Register.parse(req.body);
    return desk.register(room, direction, dialed ? { dialed } : {});
  });

  app.post('/internal/calls/:id/events', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const raw = WorkerEvent.parse(req.body);
    const { eventId, at: _at, ...body } = CallEvent.parse({ ...raw, at: new Date() });
    const result = await desk.apply(id, body, eventId);
    return { status: result.status, state: result.call.state, ...(result.status === 'rejected' ? { reason: result.reason } : {}) };
  });

  app.post('/internal/calls/:id/stages', async (req) => {
    const { id } = Id.parse(req.params);
    const { direction, ...stages } = Stages.parse(req.body);
    await desk.recordStages(id, direction, stages as Record<string, number>);
    return { ok: true };
  });

  app.post('/internal/calls/:id/transcript', async (req) => {
    const { id } = Id.parse(req.params);
    await desk.recordTranscriptLine(id, TranscriptLine.parse(req.body));
    return { ok: true };
  });

  app.post('/internal/calls/:id/tool-calls', async (req) => {
    const { id } = Id.parse(req.params);
    await desk.recordToolCall(id, ToolCallBody.parse(req.body));
    return { ok: true };
  });

  const QueueBody = z.object({
    label: z.string().min(1).max(80),
    phone: z.string().regex(/^\+?[\d\s().-]{10,20}$/),
    language: z.enum(LANGS as [Lang, ...Lang[]]),
    usState: z.string().length(2).nullable().default(null),
    consent: z.boolean(),
    doNotCall: z.boolean().default(false),
    /** One of the pack's outbound reasons. */
    reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    /** The pack its calls use; absent, the desk's. */
    packId: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/).optional(),
  });
  app.post('/api/outbound', async (req, reply) => packErrors(reply, () => desk.queueOutbound(QueueBody.parse(req.body), scopeOf(req))));
  app.get('/api/outbound', async (req) => desk.outboundJobs(scopeOf(req)));
  app.get('/api/outbound/:jobId', async (req, reply) => {
    const { jobId } = z.object({ jobId: z.string() }).parse(req.params);
    const job = z.uuid().safeParse(jobId).success ? await desk.outboundJob(jobId, scopeOf(req)) : null;
    return job ?? reply.code(404).send({ error: 'no such outbound job' });
  });

  // Draining. On Linux the worker's SIGTERM handler asks for this; anywhere, an operator script can.
  const Worker = z.object({ id: z.string().min(1).max(100) });
  app.post('/internal/workers/:id/drain', async (req) => {
    await desk.drainWorker(Worker.parse(req.params).id);
    return { ok: true };
  });
  // A worker polls this every second; with its role (and capacity), the poll is also its report for operations.
  app.get('/internal/workers/:id', async (req) => {
    const { id } = Worker.parse(req.params);
    const r = z
      .object({ role: z.string().max(32).optional(), slots: z.coerce.number().min(0).max(10_000).optional(), load: z.coerce.number().min(0).max(100).optional() })
      .parse(req.query);
    if (r.role) await desk.reportWorker(id, { role: r.role, slots: r.slots ?? null, load: r.load ?? null });
    return { draining: await desk.isDraining(id) };
  });

  // Orgs, operator accounts and billing (billingRoutes.ts).
  billingRoutes(app, desk.billing, options.usageFeed, () => new Date(), {
    principalOf,
    scopeOf,
  });

  // Operations, for org admins (the onRequest hook). Counts, states and presence only.
  app.get('/admin/health', async () => {
    const [h, inf] = await Promise.all([health(desk, env), inference.get().catch(() => null)]);
    // The shape the Health page reads; 'unknown' means nobody has reported a refusal recently.
    return { ...h, inference: inf ? { status: inf.status, lastProbeAt: inf.at, lastResult: inf.detail, source: inf.source } : { status: 'unknown', lastProbeAt: null, lastResult: null } };
  });
  app.post('/admin/preflight', async () => preflight(desk, env));
  app.get('/admin/workers', async () => desk.workers());
  app.post('/admin/workers/:id/drain', async (req) => {
    const { id } = Worker.parse(req.params);
    await desk.drainWorker(id);
    const since = await desk.drainingSince(id);
    return { workerId: id, drainingSince: since === undefined ? null : new Date(since).toISOString() };
  });
  app.get('/internal/calls/:id/interpreter', async (req) => (await desk.interpreterOf(Id.parse(req.params).id)) ?? {});
  app.post('/internal/calls/:id/handover-context', async (req) => {
    const { lines } = z.object({ lines: z.array(z.string().max(2000)).max(20) }).parse(req.body);
    await desk.stashContext(Id.parse(req.params).id, lines);
    return { ok: true };
  });
  app.get('/internal/calls/:id/handover-context', async (req) => ({ lines: await desk.takeContext(Id.parse(req.params).id) }));

  // Domain packs (docs/decisions.md, 14): versioned, validated, live. Operators edit; workers read.
  const PackId = z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/) });
  const PackVersion = PackId.extend({ version: z.coerce.number().int().min(1) });
  const packs = () => {
    if (!desk.packs) throw new Error('packs are not configured');
    return desk.packs.store;
  };
  const packErrors = async (reply: FastifyReply, run: () => Promise<unknown>) => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof PackInvalid) return reply.code(422).send({ error: 'invalid pack', issues: err.issues });
      if (err instanceof PackNotFound) return reply.code(404).send({ error: `no such pack: ${err.message}` });
      if (err instanceof PackNotEnabled) return reply.code(409).send({ error: err.message });
      if (err instanceof Forbidden) return reply.code(403).send({ error: err.message });
      if (err instanceof PackConflict) return reply.code(409).send({ error: err.message, activeVersion: err.activeVersion, latestVersion: err.latestVersion });
      throw err;
    }
  };
  // An org sees and changes its own packs only; another org's pack is "not found". Reading is for
  // every operator of the org; publishing, rollback, enabling and numbers are for its admins.
  const ownPack = async (req: { params: unknown }) => {
    const { id } = PackId.parse(req.params);
    await packs().assertIn(id, scopeOf(req));
    return id;
  };
  app.get('/api/packs', async (req) => packs().list(scopeOf(req)));
  app.get('/api/packs/:id', async (req, reply) => packErrors(reply, async () => packs().active(await ownPack(req))));
  app.get('/api/packs/:id/versions', async (req, reply) => packErrors(reply, async () => packs().versions(await ownPack(req))));
  app.get('/api/packs/:id/versions/:version', async (req, reply) => {
    const { version } = PackVersion.parse(req.params);
    return packErrors(reply, async () => packs().version(await ownPack(req), version));
  });
  // Which pack answers which of our numbers. Numbers come back as their last 4 digits only.
  app.get('/api/pack-routes', async (req) => packs().routes(scopeOf(req)));
  app.put('/api/pack-routes', async (req, reply) => {
    const { number, packId } = z.object({ number: z.string().regex(/^\+?[\d\s().-]{10,20}$/), packId: PackId.shape.id }).parse(req.body);
    return packErrors(reply, async () => (adminOnly(req), await packs().setRoute(number, packId, scopeOf(req)), { ok: true }));
  });
  app.delete('/api/pack-routes/:last4', async (req, reply) => {
    const { last4 } = z.object({ last4: z.string().regex(/^\d{4}$/) }).parse(req.params);
    return packErrors(reply, async () => {
      adminOnly(req);
      return (await packs().deleteRoute(last4, scopeOf(req))) ? { ok: true } : reply.code(404).send({ error: 'no single route ends in those digits' });
    });
  });
  // Evals: workers' eval runner posts results; a pack is enabled only after its active version passed.
  app.get('/api/packs/:id/evals', async (req, reply) => packErrors(reply, async () => packs().evals(await ownPack(req))));
  app.post('/internal/packs/:id/evals', async (req, reply) => {
    const run = z
      .object({
        version: z.number().int().min(1),
        passed: z.boolean(),
        cases: z.number().int().min(0),
        failures: z.number().int().min(0),
        report: z.array(z.object({ id: z.string().max(80), passed: z.boolean(), why: z.string().max(500).optional() })).max(200),
      })
      .parse(req.body);
    const { version, ...rest } = run;
    return packErrors(reply, async () => ({ ok: true, ...(await packs().recordEval(PackId.parse(req.params).id, version, rest)) }));
  });
  app.post('/api/packs/:id/enable', async (req, reply) => packErrors(reply, async () => (adminOnly(req), await packs().enable(await ownPack(req)), { ok: true })));
  app.post('/api/packs/:id/disable', async (req, reply) => {
    const { id } = PackId.parse(req.params);
    if (desk.packs?.packId === id) return reply.code(409).send({ error: 'this is the desk pack (DESK_PACK): it answers every number without a route' });
    return packErrors(reply, async () => (adminOnly(req), await packs().disable(await ownPack(req)), { ok: true }));
  });
  app.post('/api/packs/:id/validate', async (req) => {
    const scope = scopeOf(req);
    return { issues: await packs().check((req.body as { body?: unknown })?.body, scope === 'all' ? null : scope) };
  });

  // Secrets for pack tools: people set, rotate and remove them, and see names and dates; values never come back.
  const secrets = () => {
    if (!desk.secrets) throw new Error('secrets are not configured');
    return desk.secrets;
  };
  const SecretName = z.object({ name: z.string().regex(SECRET_NAME) });
  const secretErrors = async (reply: FastifyReply, run: () => Promise<unknown>) => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof SecretNotFound) return reply.code(404).send({ error: `no such secret: ${err.message}` });
      if (err instanceof SecretsUnavailable) return reply.code(503).send({ error: err.message });
      if (err instanceof SecretPrecondition) return reply.code(412).send({ error: err.message });
      if (err instanceof Forbidden) return reply.code(403).send({ error: err.message });
      throw err;
    }
  };
  /** The org whose secrets a request manages: the principal's, or (tests without identity) the desk pack's. */
  const secretOrg = async (req: object): Promise<string> => {
    const scope = scopeOf(req);
    if (scope !== 'all') return scope;
    const org = desk.packs ? await packs().orgOf(desk.packs.packId).catch(() => null) : null;
    if (!org) throw new SecretsUnavailable('secrets belong to an org, and none is configured');
    return org;
  };
  app.get('/api/secrets', async (req, reply) => secretErrors(reply, async () => (adminOnly(req), secrets().list(await secretOrg(req)))));
  app.put('/api/secrets/:name', async (req, reply) => {
    const { name } = SecretName.parse(req.params);
    const { value } = z.object({ value: z.string().min(1).max(4096) }).parse(req.body);
    // If-None-Match: * creates only; If-Match: * replaces only. Neither: create or rotate, as before.
    const create = req.headers['if-none-match'] === '*';
    const replace = req.headers['if-match'] === '*';
    if (create && replace) return reply.code(400).send({ error: 'send If-None-Match or If-Match, not both' });
    const mode: SetMode = create ? 'create' : replace ? 'replace' : 'upsert';
    return secretErrors(reply, async () => (adminOnly(req), await secrets().set(await secretOrg(req), name, value, mode), { ok: true }));
  });
  app.delete('/api/secrets/:name', async (req, reply) => {
    const { name } = SecretName.parse(req.params);
    return secretErrors(reply, async () => (adminOnly(req), (await secrets().delete(await secretOrg(req), name)) ? { ok: true } : reply.code(404).send({ error: 'no such secret' })));
  });
  // Workers only (internal token): the value, recorded with the call and worker that asked.
  app.get('/internal/secrets/:name', async (req, reply) => {
    const { name } = SecretName.parse(req.params);
    // The call names the org: a worker gets the secret of the org whose call it is running, never another's.
    const q = z.object({ callId: z.string().uuid(), worker: z.string().max(100).optional() }).parse(req.query);
    return secretErrors(reply, async () => secrets().retrieve(name, q));
  });
  app.post('/api/packs/:id', async (req, reply) => {
    const { body, note, baseVersion } = z.object({ body: z.unknown(), note: z.string().max(200).optional(), baseVersion: z.number().int().min(0).optional() }).parse(req.body);
    return packErrors(reply, async () => (adminOnly(req), packs().publish(PackId.parse(req.params).id, body, note, baseVersion, scopeOf(req))));
  });
  app.post('/api/packs/:id/activate', async (req, reply) => {
    const { version, force } = z.object({ version: z.number().int().min(1), force: z.boolean().default(false) }).parse(req.body);
    return packErrors(reply, async () => (adminOnly(req), { ok: true, ...(await packs().activate(await ownPack(req), version, force)) }));
  });
  // Workers get the live version (what new calls use); the eval runner measures the newest, not yet live.
  app.get('/internal/packs/:id', async (req, reply) => packErrors(reply, () => packs().live(PackId.parse(req.params).id)));
  app.get('/internal/packs/:id/latest', async (req, reply) => packErrors(reply, () => packs().active(PackId.parse(req.params).id)));
  app.get('/internal/packs/:id/versions/:version', async (req, reply) => {
    const { id, version } = PackVersion.parse(req.params);
    return packErrors(reply, () => packs().version(id, version));
  });

  app.post('/internal/calls/:id/dial', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const target = await desk.claimDial(id);
    // Someone else already dialed this attempt, or the job moved on: never ring twice.
    return target ?? reply.code(409).send({ error: 'already dialed, or nothing to dial' });
  });

  app.post('/internal/calls/:id/outcome', async (req) => {
    const { id } = Id.parse(req.params);
    const { outcome } = z.object({ outcome: z.enum(DIAL_OUTCOMES) }).parse(req.body);
    return { job: await desk.dialOutcome(id, outcome) };
  });

  app.post('/internal/calls/:id/heartbeat', async (req) => {
    const { id } = Id.parse(req.params);
    const { role, attempt, workerId } = Beat.parse(req.body);
    return desk.heartbeat(id, role, attempt, workerId);
  });

  return app;
}
