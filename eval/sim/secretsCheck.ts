/**
 * Secrets end to end, without any model: the running API, Postgres and Redis, and the workers' own
 * retrieval code. Storing, never listing a value, retrieval with an audit, the worker cache, a rotation
 * reaching a worker through Redis, a webhook signing with the current value, and deletion.
 *   tsx --env-file=.env eval/sim/secretsCheck.ts    (needs `pnpm dev` and SECRETS_KEY)
 */
import { BUILT_IN, type PackBody } from '@desk/packs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { intakeRegistry } from '../../apps/intake/src/tools.ts';
import { sign } from '../../apps/intake/src/webhook.ts';
import { workerSecrets } from '../../apps/interpreter/src/secrets.ts';
import { signInAs } from './session.ts';

const API = process.env.API_URL!;
// The desk's /api is per org (docs/decisions.md, 21): this runs as riverside-admin, an admin: it publishes packs or sets secrets.
await signInAs('riverside-admin');
const NAME = `check-hook-${Date.now().toString(36)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  ${detail}` : ''}`);
};
const put = (value: string) => fetch(`${API}/api/secrets/${NAME}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }) });
const uses = async () => ((await (await fetch(`${API}/api/secrets`)).json()) as Array<{ name: string; recentUses: number }>).find((s) => s.name === NAME)?.recentUses;

// A local service that records the signature it received.
const got: Array<{ sig: string; ts: string; body: string }> = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c)).on('end', () => {
    got.push({ sig: String(req.headers['x-desk-signature']), ts: String(req.headers['x-desk-timestamp']), body });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as { port: number }).port;

const pack: PackBody = structuredClone(BUILT_IN.clinic!);
pack.tools.push({
  name: 'check_appointment',
  description: 'Look up whether the caller has an appointment on a given day.',
  parameters: { type: 'object', properties: { day: { type: 'string' } }, required: ['day'] },
  phases: ['intake'],
  effect: 'read',
  enabled: true,
  timeoutMs: 2000,
  handler: { kind: 'webhook', url: `http://127.0.0.1:${port}/hook`, secret: NAME, auth: 'hmac' },
});

try {
  const refused = (await (await fetch(`${API}/api/packs/clinic/validate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: pack }) })).json()) as { issues: string[] };
  check('a pack naming a secret that does not exist is refused', refused.issues.some((i) => i.includes(NAME)), refused.issues.join('; '));

  const first = randomBytes(16).toString('hex');
  check('the secret is stored', (await put(first)).ok);
  const listed = await (await fetch(`${API}/api/secrets`)).text();
  check('listing shows the name, never the value', listed.includes(NAME) && !listed.includes(first));
  const valid = (await (await fetch(`${API}/api/packs/clinic/validate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: pack }) })).json()) as { issues: string[] };
  check('the same pack is accepted once the secret exists', valid.issues.length === 0, valid.issues.join('; '));
  const noToken = await fetch(`${API}/internal/secrets/${NAME}`);
  check('the value is not readable without the internal token', noToken.status === 401 || noToken.status === 403, String(noToken.status));

  const secretOf = workerSecrets();
  const before = (await uses()) ?? 0;
  check('a worker retrieves the value', (await secretOf(NAME)) === first);
  await secretOf(NAME);
  check('the second retrieval comes from the worker cache (one audited retrieval, not two)', (await uses()) === before + 1, `uses ${before} -> ${await uses()}`);

  // A webhook call through the real registry signs with the stored value.
  const ctx = { callId: 'c', desk: { event: async () => undefined, toolCall: async () => {} }, language: () => 'es', setLanguage() {}, phase: () => 'intake', setPhase() {}, offerRound: () => 0, requestEnd() {}, leaving: () => false };
  const tool = intakeRegistry(pack, { id: 'clinic', version: 0 }, secretOf).forPhase('intake', ctx as never).find((t) => (t as { name?: string }).name === 'check_appointment')!;
  await tool.execute({ day: 'Thursday' } as never, { toolCallId: 't', ctx: {} as never, abortSignal: new AbortController().signal });
  const a = got.at(-1)!;
  check('the webhook request is signed with the stored value', a.sig === `sha256=${sign(first, a.ts, a.body)}`);

  // Rotate: the API announces it on Redis, and the worker drops its cached value at once.
  const second = randomBytes(16).toString('hex');
  await put(second);
  await sleep(500);
  check('after a rotation the worker has the new value without waiting out its cache', (await secretOf(NAME)) === second);
  await tool.execute({ day: 'Thursday' } as never, { toolCallId: 't2', ctx: {} as never, abortSignal: new AbortController().signal });
  const b = got.at(-1)!;
  check('and the next webhook request is signed with it', b.sig === `sha256=${sign(second, b.ts, b.body)}` && b.sig !== `sha256=${sign(first, b.ts, b.body)}`);

  await fetch(`${API}/api/secrets/${NAME}`, { method: 'DELETE' });
  await sleep(500);
  const gone = await secretOf(NAME).then(() => 'still there', (err: Error) => err.message);
  check('a deleted secret stops working at once', /does not exist/.test(gone), gone);
} catch (err) {
  failures++;
  console.error(err);
} finally {
  await fetch(`${API}/api/secrets/${NAME}`, { method: 'DELETE' }).catch(() => {});
  server.close();
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
}
