/**
 * Webhook tools against a real local HTTP server: what is sent, how it is signed, and everything that
 * must make the tool fail instead of acting or answering. Run through the registry, as calls run them.
 */
import { BUILT_IN, type ToolSpec } from '@desk/packs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { intakeRegistry } from '../src/tools.ts';
import { sign } from '../src/webhook.ts';

let server: Server;
let port = 0;
let respond: (req: IncomingMessage, body: string, res: ServerResponse) => void;
const received: Array<{ headers: IncomingMessage['headers']; body: string; url: string }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ headers: req.headers, body, url: req.url ?? '' });
      respond(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as { port: number }).port;
  process.env.WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';
  process.env.TEST_HOOK_SECRET = 'test-secret-not-real';
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  received.length = 0;
  respond = (_req, _body, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ appointment: 'Thursday 10:00' }));
});

const spec = (over: Partial<ToolSpec> = {}): ToolSpec => ({
  name: 'check_appointment',
  description: 'Look up whether the caller has an appointment on a given day, and at what time.',
  parameters: { type: 'object', properties: { day: { type: 'string' } }, required: ['day'] },
  phases: ['intake'],
  effect: 'read',
  enabled: true,
  timeoutMs: 1000,
  handler: { kind: 'webhook', url: `http://127.0.0.1:${port}/hooks/appointment`, secretEnv: 'TEST_HOOK_SECRET' },
  ...over,
});

const audit: Array<{ tool: string; ok: boolean; reason?: string; argNames: string[] }> = [];
const context = {
  callId: 'call-1',
  desk: { event: async () => undefined, toolCall: async (_id: string, t: (typeof audit)[number]) => void audit.push(t) },
  language: () => 'es' as const,
  setLanguage: () => {},
  phase: () => 'intake' as const,
  setPhase: () => {},
  offerRound: () => 0,
  requestEnd: () => {},
  leaving: () => false,
};
async function call(s: ToolSpec, args: unknown = { day: 'jueves' }) {
  const body = { ...BUILT_IN.clinic!, tools: [s] };
  const [tool] = intakeRegistry(body, { id: 'clinic', version: 7 }).forPhase('intake', context as never);
  try {
    return { ok: true as const, result: await tool!.execute(args as never, { toolCallId: 't1', ctx: {} as never, abortSignal: new AbortController().signal }) };
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
  }
}

describe('a webhook tool', () => {
  it("posts the model's arguments with the call and pack, signed, and returns the service's answer", async () => {
    const r = await call(spec());
    expect(r).toEqual({ ok: true, result: { appointment: 'Thursday 10:00' } });
    const req = received[0]!;
    expect(JSON.parse(req.body)).toEqual({
      tool: 'check_appointment',
      arguments: { day: 'jueves' },
      call: { id: 'call-1', language: 'es', phase: 'intake' },
      pack: { id: 'clinic', version: 7 },
    });
    const ts = String(req.headers['x-desk-timestamp']);
    expect(req.headers['x-desk-signature']).toBe(`sha256=${sign('test-secret-not-real', ts, req.body)}`);
    expect(Math.abs(Date.now() / 1000 - Number(ts))).toBeLessThan(5);
  });

  it('is audited with argument names only', async () => {
    audit.length = 0;
    await call(spec());
    expect(audit).toEqual([expect.objectContaining({ tool: 'check_appointment', ok: true, argNames: ['day'] })]);
  });

  const failures: Array<[string, (req: IncomingMessage, body: string, res: ServerResponse) => void, RegExp]> = [
    ['an error status', (_q, _b, res) => res.writeHead(503).end(), /answered 503/],
    ['an answer that is not JSON', (_q, _b, res) => res.writeHead(200).end('<html>'), /did not answer with JSON/],
    ['an answer that is a list, not an object', (_q, _b, res) => res.writeHead(200).end('[1,2]'), /JSON object/],
    ['an answer over 16 KB', (_q, _b, res) => res.writeHead(200).end(JSON.stringify({ x: 'a'.repeat(20_000) })), /too much data/],
    ['a redirect (it could leave the allowlist)', (_q, _b, res) => res.writeHead(302, { location: 'http://example.com/' }).end(), /did not happen/],
    ['no answer within the timeout', () => {}, /timed out/],
  ];
  for (const [what, handler, error] of failures) {
    it(`fails, and tells the model it did not happen, on ${what}`, async () => {
      respond = handler;
      const r = await call(spec());
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toMatch(/check_appointment did not happen/);
      expect(!r.ok && r.error).toMatch(error);
    });
  }

  it('refuses a host this worker does not allow, whatever the pack says, without sending anything', async () => {
    const r = await call(spec({ handler: { kind: 'webhook', url: `http://localhost:${port}/x`, secretEnv: 'TEST_HOOK_SECRET' } }));
    expect(!r.ok && r.error).toMatch(/not an allowed webhook host/);
    expect(received).toHaveLength(0);
  });

  it('refuses to run without its signing secret, without sending anything', async () => {
    const r = await call(spec({ handler: { kind: 'webhook', url: `http://127.0.0.1:${port}/x`, secretEnv: 'MISSING_SECRET_VAR' } }));
    expect(!r.ok && r.error).toMatch(/signing secret is missing/);
    expect(received).toHaveLength(0);
  });

  it('a disabled tool is not offered to the model at all', () => {
    const body = { ...BUILT_IN.clinic!, tools: [spec({ enabled: false })] };
    expect(intakeRegistry(body).names()).toEqual([]);
  });
});
