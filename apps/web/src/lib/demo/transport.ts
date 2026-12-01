/**
 * The demo API: answers every route from the in-memory fixtures, applies the same rules the API does
 * (claim conflicts, release to the queue, publish creates a version, secrets never come back), and
 * runs a small scripted timeline on the queue so the desk moves on its own.
 */
import { secretsUsed, validatePack as validatePackBody, PackBody as PackBodySchema } from '@desk/packs';
import type { TransportRequest, TransportResponse, Transport } from '../http.ts';
import type { CallSummary, OutboundJob, QueueOutboundBody } from '../types.ts';
import { DEMO_IDS, jobDetail, makeDemoDb, type DemoDb } from './fixtures.ts';
import { DEMO_SCENARIO } from './mode.ts';

export type DemoStreamMessage =
  | { type: 'snapshot'; calls: CallSummary[] }
  | { type: 'call'; call: CallSummary; id: string }
  | { type: 'ping' };

const db: DemoDb = makeDemoDb(DEMO_SCENARIO);
const listeners = new Set<(m: DemoStreamMessage) => void>();
const now = () => new Date().toISOString();

const respond = (status: number, json: unknown): TransportResponse => ({ status, date: new Date().toUTCString(), json });
const notFoundRoute = (req: TransportRequest) => respond(404, { message: `Route ${req.method}:${req.path.split('?')[0]} not found`, error: 'Not Found', statusCode: 404 });

const PHASE2_PREFIXES = ['/api/config', '/api/callbacks', '/admin/'];
const isPhase2 = (req: TransportRequest, path: string, q: URLSearchParams) =>
  PHASE2_PREFIXES.some((p) => path.startsWith(p)) ||
  /^\/api\/calls\/[^/]+(\/(events|tool-calls|stages|transcript))?$/.test(path) && req.method === 'GET' ||
  /^\/api\/outbound\/[^/]+$/.test(path) ||
  (path === '/api/calls' && q.get('include') === 'ended');

function broadcast(call: CallSummary) {
  for (const l of listeners) l({ type: 'call', call, id: `${call.id}:${call.version ?? 0}` });
}

/** Applies a change to an open call and announces it, like the API's bus. Ended calls move to history. */
export function patchDemoCall(id: string, patch: Partial<CallSummary>): CallSummary | null {
  const current = db.open.get(id);
  if (!current) return null;
  const next: CallSummary = { ...current, ...patch, updatedAt: now(), version: (current.version ?? 0) + 1 };
  if (next.state === 'ended') {
    db.open.delete(id);
    const endedAt = next.updatedAt;
    const finished = { ...next, endedAt, durationMs: Date.parse(endedAt) - Date.parse(next.createdAt) };
    db.history.unshift(finished);
    broadcast(finished);
    return finished;
  }
  db.open.set(id, next);
  broadcast(next);
  return next;
}

export function getDemoCall(id: string): CallSummary | null {
  return db.open.get(id) ?? db.history.find((c) => c.id === id) ?? null;
}

/** The demo event stream. The 'stale' scenario stops after its snapshot. */
export function subscribeDemoStream(listener: (m: DemoStreamMessage) => void): () => void {
  listeners.add(listener);
  const first = setTimeout(() => listener({ type: 'snapshot', calls: [...db.open.values()] }), 150);
  const ping = DEMO_SCENARIO === 'stale' ? null : setInterval(() => listener({ type: 'ping' }), 15_000);
  if (DEMO_SCENARIO === 'stale') listeners.delete(listener);
  return () => {
    clearTimeout(first);
    if (ping) clearInterval(ping);
    listeners.delete(listener);
  };
}

// ---- The queue's own timeline: new facts, a call asking for a person, a call ending. ----

let timelineStarted = false;
export function startDemoQueueTimeline(): void {
  if (timelineStarted || DEMO_SCENARIO === 'empty' || DEMO_SCENARIO === 'stale') return;
  timelineStarted = true;
  const at = (ms: number, run: () => void) => setTimeout(run, ms);
  at(12_000, () => {
    const c = db.open.get(DEMO_IDS.metformin);
    if (c?.brief && c.state === 'offered')
      patchDemoCall(c.id, { brief: { ...c.brief, facts: [...c.brief.facts, 'Voice 2 says the bottle reads 850 mg'] } });
  });
  at(20_000, () => {
    const c = db.open.get(DEMO_IDS.dialing);
    if (c?.state === 'dialing') patchDemoCall(c.id, { state: 'ai_active' });
  });
  at(35_000, () => {
    const c = db.open.get(DEMO_IDS.aiInbound);
    if (c?.state === 'ai_active')
      patchDemoCall(c.id, {
        state: 'offered',
        offeredAt: now(),
        offerRound: 1,
        brief: { reason: 'Side effects from amoxicillin', language: 'es', facts: ['Started amoxicilina 500 mg on Monday', 'Has a rash on both arms'], openQuestions: ['Any trouble breathing'] },
      });
  });
  at(50_000, () => {
    const c = db.open.get(DEMO_IDS.otherHandover);
    if (c?.pendingAttempt) patchDemoCall(c.id, { bridgeAttempt: c.pendingAttempt, pendingAttempt: null });
  });
  at(65_000, () => {
    const c = db.open.get(DEMO_IDS.otherLive);
    if (c && c.state !== 'ended') patchDemoCall(c.id, { state: 'ended', endReason: 'caller' });
  });
}

// ---- Routes ----

const WITH_OPERATOR = ['claimed', 'bridging', 'live', 'degraded'];
const OPERATOR = /^[\w.-]{1,64}$/;

function claim(id: string, body: { operatorId?: string }) {
  const operatorId = body?.operatorId ?? '';
  if (!OPERATOR.test(operatorId)) return respond(400, { error: 'invalid request', issues: [{ path: ['operatorId'], message: 'Invalid string' }] });
  const c = db.open.get(id);
  if (!c) return respond(404, { error: 'no such call' });
  const mine = c.operatorId === operatorId && WITH_OPERATOR.includes(c.state);
  if (!mine && c.state !== 'offered' && c.state !== 'ai_active')
    return respond(409, { status: 'conflict', call: c, reason: `claimed is not allowed while ${c.state}` });
  let next = c;
  if (!mine) {
    const attempt = (c.lastAttempt ?? c.bridgeAttempt) + 1;
    next = patchDemoCall(id, { state: 'claimed', operatorId })!;
    setTimeout(() => {
      const cur = db.open.get(id);
      if (cur?.state === 'claimed') patchDemoCall(id, { state: 'bridging', bridgeAttempt: attempt, lastAttempt: attempt });
    }, 1200);
    setTimeout(() => {
      const cur = db.open.get(id);
      if (cur?.state === 'bridging') patchDemoCall(id, { state: 'live' });
    }, 4500);
  }
  return respond(200, { status: 'ok', call: next, url: 'demo://room', token: `demo-${id}` });
}

function release(id: string, body: { operatorId?: string }) {
  const c = db.open.get(id);
  if (!c) return respond(404, { error: 'no such call' });
  if (!WITH_OPERATOR.includes(c.state) || c.operatorId !== body?.operatorId) return respond(409, { error: `released is not allowed while ${c.state}` });
  patchDemoCall(id, { state: 'offered', operatorId: null, pendingAttempt: null, offeredAt: now(), offerRound: (c.offerRound ?? 0) + 1 });
  return respond(200, { ok: true });
}

function hangup(id: string, body: { operatorId?: string }) {
  const c = db.open.get(id);
  if (!c) return respond(404, { error: 'no such call' });
  if (c.operatorId && c.operatorId !== body?.operatorId) return respond(409, { error: 'you do not hold this call' });
  patchDemoCall(id, { state: 'ended', endReason: 'operator' });
  return respond(200, { ok: true });
}

function history(q: URLSearchParams) {
  let rows = [...db.open.values(), ...db.history].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const eq = (k: string, get: (c: CallSummary) => string | number | null | undefined) => {
    const v = q.get(k);
    if (v) rows = rows.filter((c) => String(get(c) ?? '') === v);
  };
  eq('state', (c) => c.state);
  eq('direction', (c) => c.direction);
  eq('operatorId', (c) => c.operatorId);
  eq('endReason', (c) => c.endReason);
  eq('packVersion', (c) => c.pack?.version);
  const from = q.get('from');
  const to = q.get('to');
  if (from) rows = rows.filter((c) => c.createdAt >= from);
  if (to) rows = rows.filter((c) => c.createdAt <= to);
  const start = Number(q.get('cursor') ?? 0) || 0;
  const page = rows.slice(start, start + 25);
  return respond(200, { calls: page, nextCursor: start + 25 < rows.length ? String(start + 25) : null });
}

function queueOutbound(body: QueueOutboundBody) {
  const issues: Array<{ path: string[]; message: string }> = [];
  if (!body?.label || body.label.length > 80) issues.push({ path: ['label'], message: 'Too long or empty' });
  if (!/^\+?[\d\s().-]{10,20}$/.test(body?.phone ?? '')) issues.push({ path: ['phone'], message: 'Invalid string: must match pattern' });
  if (issues.length) return respond(400, { error: 'invalid request', issues });
  const id = `job-${String(db.jobs.length + 1).padStart(4, '0')}`;
  const blocked = body.doNotCall ? 'on the do-not-call list' : !body.consent ? 'no consent to be called' : null;
  const j: OutboundJob = {
    id,
    label: body.label,
    status: blocked ? 'blocked' : 'queued',
    statusCode: blocked ? 'blocked' : 'due',
    attempts: 0,
    outcome: blocked,
    callId: null,
    room: null,
    callState: null,
    endReason: null,
    notBefore: now(),
    reason: body.reason,
    language: body.language,
    usState: body.usState,
    maxAttempts: 3,
    dialedAt: null,
  };
  db.jobs.unshift(j); // the phone is dropped here: the demo, like the API's list, never returns it
  return respond(200, { jobId: id });
}

function pack(id: string) {
  return db.packs.find((p) => p.id === id);
}

function packIssues(body: unknown): string[] {
  const issues = validatePackBody(body, new Set(db.config.webhookHosts));
  if (issues.length) return issues;
  const parsed = PackBodySchema.parse(body);
  const have = new Set(db.secrets.map((s) => s.name));
  return secretsUsed(parsed)
    .filter((n) => !have.has(n))
    .map((n) => `secret "${n}" does not exist: add it under Secrets before publishing`);
}

function packRoutes(req: TransportRequest, parts: string[]): TransportResponse | null {
  // parts: ['api','packs', id?, sub?, v?]
  if (parts.length === 2 && req.method === 'GET')
    return respond(
      200,
      db.packs.map((p) => {
        const active = p.versions.find((v) => v.info.version === p.activeVersion)!;
        return { id: p.id, name: active.body.name, activeVersion: p.activeVersion, versions: p.versions.length, updatedAt: active.info.createdAt };
      }),
    );
  const p = pack(parts[2] ?? '');
  if (!p) return respond(404, { error: `no such pack: ${parts[2]}` });
  const sub = parts[3];
  const body = req.body as { body?: unknown; note?: string; baseVersion?: number; version?: number; force?: boolean } | undefined;
  if (!sub && req.method === 'GET') {
    const v = p.versions.find((x) => x.info.version === p.activeVersion)!;
    return respond(200, { id: p.id, version: v.info.version, body: v.body });
  }
  if (!sub && req.method === 'POST') {
    const latest = Math.max(...p.versions.map((v) => v.info.version));
    // As apps/api/src/packs.ts publish(): check the body first, then refuse when the ACTIVE version is no
    // longer the one the edit began from (baseVersion). Comparing with the latest would refuse every
    // publish after a rollback, since latest is then always above active.
    const issues = packIssues(body?.body);
    if (issues.length) return respond(422, { error: 'invalid pack', issues });
    if (body?.baseVersion !== undefined && body.baseVersion !== p.activeVersion)
      return respond(409, { error: 'the pack changed since you started editing', activeVersion: p.activeVersion, latestVersion: latest });
    const version = latest + 1;
    for (const v of p.versions) v.info.active = false;
    p.versions.unshift({ info: { version, note: body?.note ?? null, createdAt: now(), active: true }, body: PackBodySchema.parse(body?.body) });
    p.activeVersion = version;
    return respond(200, { version });
  }
  if (sub === 'versions' && parts.length === 4 && req.method === 'GET') return respond(200, p.versions.map((v) => v.info));
  if (sub === 'versions' && parts.length === 5 && req.method === 'GET') {
    const v = p.versions.find((x) => x.info.version === Number(parts[4]));
    return v ? respond(200, { id: p.id, version: v.info.version, body: v.body }) : respond(404, { error: `no such pack: ${p.id} v${parts[4]}` });
  }
  if (sub === 'validate' && req.method === 'POST') return respond(200, { issues: packIssues(body?.body) });
  if (sub === 'activate' && req.method === 'POST') {
    const v = p.versions.find((x) => x.info.version === body?.version);
    if (!v) return respond(404, { error: `no such pack: ${p.id} v${body?.version}` });
    const issues = packIssues(v.body);
    if (issues.length && !body?.force) return respond(422, { error: 'invalid pack', issues });
    for (const x of p.versions) x.info.active = x === v;
    p.activeVersion = v.info.version;
    return respond(200, { ok: true });
  }
  return null;
}

function secretRoutes(req: TransportRequest, name: string | undefined): TransportResponse | null {
  if (!name && req.method === 'GET') return respond(200, db.secrets.map((x) => ({ ...x })));
  if (!name) return null;
  if (!/^[a-z][a-z0-9-]{2,63}$/.test(name)) return respond(400, { error: 'invalid request' });
  const existing = db.secrets.find((x) => x.name === name);
  if (req.method === 'PUT') {
    const value = (req.body as { value?: string } | undefined)?.value ?? '';
    if (!value) return respond(400, { error: 'invalid request' });
    if (req.headers?.['if-none-match'] === '*' && existing) return respond(412, { error: `${name} already exists` });
    if (req.headers?.['if-match'] === '*' && !existing) return respond(412, { error: `${name} does not exist` });
    if (existing) existing.rotatedAt = now();
    else db.secrets.push({ name, createdAt: now(), rotatedAt: now(), recentUses: 0 });
    return respond(200, { ok: true }); // the value is discarded: nothing can read it back
  }
  if (req.method === 'DELETE') {
    if (!existing) return respond(404, { error: 'no such secret' });
    db.secrets = db.secrets.filter((x) => x !== existing);
    return respond(200, { ok: true });
  }
  return null;
}

/** Synthetic operator accounts for ?demo: the fixtures' operators, all in the demo clinic. */
const DEMO_ACCOUNTS = [
  { id: 'sam.demo', name: 'Sam', orgId: 'riverside' },
  { id: 'maria.p', name: 'Maria P.', orgId: 'riverside' },
  { id: 'luis.r', name: 'Luis R.', orgId: 'riverside' },
  { id: 'dana.k', name: 'Dana K.', orgId: 'riverside' },
];

function route(req: TransportRequest): TransportResponse {
  const [path = '', qs = ''] = req.path.split('?');
  const q = new URLSearchParams(qs);
  if (DEMO_SCENARIO === 'phase1' && isPhase2(req, path, q)) return notFoundRoute(req);
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const body = (req.body ?? {}) as Record<string, unknown>;

  if (path === '/api/health') return respond(200, { ok: true });
  if (path === '/api/config' && req.method === 'GET') return respond(200, db.config);
  // Operator accounts: the fixture operators, plus whoever the demo signs in as.
  if (path === '/api/operators' && req.method === 'GET') return respond(200, DEMO_ACCOUNTS);
  if (parts[0] === 'api' && parts[1] === 'operators' && parts[3] === 'sign-in' && req.method === 'POST') {
    const a = DEMO_ACCOUNTS.find((x) => x.id === parts[2]);
    return a ? respond(200, a) : respond(404, { error: `no such operator: ${parts[2]}` });
  }
  if (path === '/api/calls' && req.method === 'GET') return q.get('include') === 'ended' ? history(q) : respond(200, [...db.open.values()]);
  if (parts[0] === 'api' && parts[1] === 'calls' && parts[2]) {
    const id = parts[2];
    const sub = parts[3];
    if (req.method === 'POST' && sub === 'claim') return claim(id, body);
    if (req.method === 'POST' && sub === 'release') return release(id, body);
    if (req.method === 'POST' && sub === 'hangup') return hangup(id, body);
    if (req.method === 'GET') {
      const c = getDemoCall(id);
      if (!c) return respond(404, { error: 'no such call' });
      if (!sub) return respond(200, c);
      if (sub === 'events') return respond(200, db.events[id] ?? []);
      if (sub === 'tool-calls') return respond(200, db.toolCalls[id] ?? []);
      if (sub === 'transcript') return respond(200, []);
      if (sub === 'stages') return respond(200, db.stages[id] ?? { rows: [], medians: {}, p95: {} });
    }
  }
  if (path === '/api/callbacks' && req.method === 'GET') return respond(200, db.callbacks.filter((c) => c.status === (q.get('status') ?? 'open')));
  if (parts[0] === 'api' && parts[1] === 'callbacks' && parts[2] && req.method === 'PATCH') {
    const cb = db.callbacks.find((c) => c.seq === Number(parts[2]));
    if (!cb) return respond(404, { error: 'no such callback' });
    cb.status = body.status === 'done' ? 'done' : 'open';
    cb.doneAt = cb.status === 'done' ? now() : null;
    return respond(200, { status: cb.status, doneAt: cb.doneAt });
  }
  if (path === '/api/outbound' && req.method === 'GET') return respond(200, db.jobs.map((j) => ({ ...j })));
  if (path === '/api/outbound' && req.method === 'POST') return queueOutbound(req.body as QueueOutboundBody);
  if (parts[0] === 'api' && parts[1] === 'outbound' && parts[2] && req.method === 'GET') {
    const j = db.jobs.find((x) => x.id === parts[2]);
    return j ? respond(200, jobDetail(j, [...db.open.values(), ...db.history])) : respond(404, { error: 'no such job' });
  }
  if (parts[0] === 'api' && parts[1] === 'packs') return packRoutes(req, parts) ?? notFoundRoute(req);
  if (parts[0] === 'api' && parts[1] === 'secrets') return secretRoutes(req, parts[2]) ?? notFoundRoute(req);
  if (path === '/admin/health' && req.method === 'GET') return respond(200, db.health);
  if (path === '/admin/preflight' && req.method === 'POST') {
    const problems = db.preflight.filter((c) => c.status === 'warn' || c.status === 'block').length;
    return respond(200, { ok: !db.preflight.some((c) => c.status === 'block'), problems, checkedAt: now(), checks: db.preflight });
  }
  if (path === '/admin/workers' && req.method === 'GET') return respond(200, db.workers);
  if (parts[0] === 'admin' && parts[1] === 'workers' && parts[3] === 'drain' && req.method === 'POST') {
    const w = db.workers.find((x) => x.id === parts[2]);
    if (!w) return respond(404, { error: 'no such worker' });
    w.drainingSince ??= now();
    return respond(200, { workerId: w.id, drainingSince: w.drainingSince });
  }
  return notFoundRoute(req);
}

export const demoTransport: Transport = {
  async request(req) {
    await new Promise((r) => setTimeout(r, 120 + Math.random() * 180)); // feels like a network
    return route(req);
  },
};
