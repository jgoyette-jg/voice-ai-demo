import { timingSafeEqual } from 'node:crypto';
import { CallEvent } from '@desk/domain';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { z } from 'zod';
import type { CallSummary, Desk } from './desk.ts';
import { DIAL_OUTCOMES } from './outbound.ts';
import { CallNotFound } from './store.ts';

const OperatorBody = z.object({ operatorId: z.string().regex(/^[\w.-]{1,64}$/) });
const Id = z.object({ id: z.uuid() });
const Register = z.object({ room: z.string().min(1).max(200), direction: z.enum(['inbound', 'outbound']).default('inbound') });
const ToolCallBody = z.object({
  tool: z.string().max(64),
  argNames: z.array(z.string().max(64)).max(20),
  ok: z.boolean(),
  reason: z.string().max(300).optional(),
  durationMs: z.number().min(0),
});
const Stages = z.object({ direction: z.string().max(32) }).catchall(z.number().min(0).max(120_000));
const Beat = z.object({ role: z.enum(['interpreter', 'intake']), attempt: z.number().int().min(0).default(0), workerId: z.string().max(100).optional() });
// Workers supply the event id (so retries deduplicate); the API supplies the time.
const WorkerEvent = z.object({ eventId: z.string().min(1).max(200) }).passthrough();

/**
 * Operator routes have no authentication: this runs on one machine for a demo, with synthetic data.
 * Worker routes need the shared INTERNAL_TOKEN.
 */
export function buildApp(desk: Desk, internalToken: string): FastifyInstance {
  const app = Fastify({ logger: false });
  const secret = Buffer.from(internalToken);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'invalid request', issues: err.issues });
    if (err instanceof CallNotFound) return reply.code(404).send({ error: 'no such call' });
    console.error(err);
    return reply.code(500).send({ error: 'internal error' });
  });

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/internal/')) return;
    const given = Buffer.from(String(req.headers['x-internal-token'] ?? ''));
    if (given.length !== secret.length || !timingSafeEqual(given, secret)) return reply.code(401).send({ error: 'unauthorized' });
  });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/calls', async () => desk.open());

  // Live updates: one snapshot, then every change. The browser reconnects on its own.
  app.get('/api/events', async (req, reply: FastifyReply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const onCall = (call: CallSummary) => send('call', call);
    desk.changes.on('call', onCall);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(keepAlive);
      desk.changes.off('call', onCall);
    });
    send('snapshot', await desk.open());
  });

  app.post('/api/calls/:id/claim', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const result = await desk.claim(id, OperatorBody.parse(req.body).operatorId);
    return result.status === 'ok' ? result : reply.code(409).send(result);
  });

  app.post('/api/calls/:id/release', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const result = await desk.release(id, OperatorBody.parse(req.body).operatorId);
    return result.status === 'rejected' ? reply.code(409).send({ error: result.reason }) : { ok: true };
  });

  app.post('/api/calls/:id/hangup', async (req) => {
    const { id } = Id.parse(req.params);
    OperatorBody.parse(req.body);
    await desk.hangup(id, 'operator');
    return { ok: true };
  });

  app.post('/internal/calls', async (req) => {
    const { room, direction } = Register.parse(req.body);
    return desk.register(room, direction);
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

  app.post('/internal/calls/:id/tool-calls', async (req) => {
    const { id } = Id.parse(req.params);
    await desk.recordToolCall(id, ToolCallBody.parse(req.body));
    return { ok: true };
  });

  const QueueBody = z.object({
    label: z.string().min(1).max(80),
    phone: z.string().regex(/^\+?[\d\s().-]{10,20}$/),
    language: z.enum(['en', 'es']),
    usState: z.string().length(2).nullable().default(null),
    consent: z.boolean(),
    doNotCall: z.boolean().default(false),
    reason: z.enum(['appointment_reminder', 'lab_results_ready']),
  });
  app.post('/api/outbound', async (req) => desk.queueOutbound(QueueBody.parse(req.body)));
  app.get('/api/outbound', async () => desk.outboundJobs());

  // Draining. On Linux the worker's SIGTERM handler asks for this; anywhere, an operator script can.
  const Worker = z.object({ id: z.string().min(1).max(100) });
  app.post('/internal/workers/:id/drain', async (req) => {
    await desk.drainWorker(Worker.parse(req.params).id);
    return { ok: true };
  });
  app.get('/internal/workers/:id', async (req) => ({ draining: await desk.isDraining(Worker.parse(req.params).id) }));
  app.get('/internal/calls/:id/interpreter', async (req) => (await desk.interpreterOf(Id.parse(req.params).id)) ?? {});
  app.post('/internal/calls/:id/handover-context', async (req) => {
    const { lines } = z.object({ lines: z.array(z.string().max(2000)).max(20) }).parse(req.body);
    await desk.stashContext(Id.parse(req.params).id, lines);
    return { ok: true };
  });
  app.get('/internal/calls/:id/handover-context', async (req) => ({ lines: await desk.takeContext(Id.parse(req.params).id) }));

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
