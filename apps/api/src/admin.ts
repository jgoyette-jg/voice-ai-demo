import { normalize } from '@desk/domain';
import { allowedWebhookHosts, defaultPackId } from '@desk/packs';
import type { Desk } from './desk.ts';

/**
 * Operations: health, readiness and workers (docs/ui-spec.json, S17). Counts, states and presence only:
 * never a value, a credential, a phone number or anything a caller said.
 */

/** What the operator screens may know about this deployment. Non-secret values only. */
export interface DeskConfig {
  deskPack: string;
  simDial: boolean;
  outboundConfigured: boolean;
  /** Real numbers this deployment may ring: DIAL_ALLOWLIST plus our own number. Simulated numbers are not counted. */
  allowlistCount: number;
  webhookHosts: string[];
  secretsStoreReady: boolean;
  features: { history: boolean; callbacks: boolean; ops: boolean };
  /** CALL_RECORDER=1 (local testing): the operator's browser lets the hidden 'recorder' hear its mic. */
  recorder: boolean;
}

const on = (v: string | undefined) => !!v && v !== '0' && v !== 'false';

export function deskConfig(env: NodeJS.ProcessEnv, s: { outboundConfigured: boolean; secretsStoreReady: boolean }): DeskConfig {
  const listed = (env.DIAL_ALLOWLIST ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const own = env.PHONE_NUMBER ? [env.PHONE_NUMBER] : [];
  return {
    deskPack: env.DESK_PACK ?? defaultPackId(),
    simDial: env.SIM_DIAL === '1',
    outboundConfigured: s.outboundConfigured,
    allowlistCount: new Set([...listed, ...own].map(normalize)).size,
    webhookHosts: [...allowedWebhookHosts(env.WEBHOOK_ALLOWED_HOSTS)].sort(),
    secretsStoreReady: s.secretsStoreReady,
    features: { history: true, callbacks: true, ops: !!env.ADMIN_TOKEN },
    recorder: env.CALL_RECORDER === '1',
  };
}

export interface Check {
  group: 'switches' | 'safety' | 'credentials' | 'services' | 'models';
  name: string;
  status: 'ok' | 'warn' | 'block' | 'unchecked';
  message: string;
  fix?: string;
}

const DEV: Array<[string, string]> = [
  ['SIM_DIAL', 'fictional 555-01xx numbers would be "answered" by a simulation instead of ringing'],
  ['FAULT_INJECTION', 'interpreters publish their process id so a test can kill one'],
  ['DEBUG_TRANSCRIPTS', 'the intake logs what callers say; real calls carry health details'],
  ['INTERPRETER_TEST', 'the interpreter plays test tones instead of interpreting'],
];
const CREDENTIALS = ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'INTERNAL_TOKEN', 'PHONE_NUMBER', 'SIP_OUTBOUND_TRUNK_ID', 'DATABASE_URL', 'REDIS_URL'];

/** The environment half of scripts/preflight.ts, as the running API sees it. Presence only, never a value. */
export function envChecks(env: NodeJS.ProcessEnv): Check[] {
  const out: Check[] = [];
  for (const [name, why] of DEV) {
    out.push(
      on(env[name])
        ? { group: 'switches', name, status: 'block', message: `${name} is on: ${why}`, fix: `set ${name}="0" in .env and restart pnpm dev` }
        : { group: 'switches', name, status: 'ok', message: `${name} off` },
    );
  }
  out.push(
    env.INTERPRETER_KRISP === '0'
      ? { group: 'safety', name: 'INTERPRETER_KRISP', status: 'warn', message: 'noise isolation is off on the phone leg', fix: 'remove INTERPRETER_KRISP from .env' }
      : { group: 'safety', name: 'INTERPRETER_KRISP', status: 'ok', message: 'noise isolation on' },
    env.INTERPRETER_ENGINE === 's2s'
      ? { group: 'safety', name: 'INTERPRETER_ENGINE', status: 'warn', message: 'every call uses speech-to-speech, which cannot check doses first', fix: 'remove it unless that is the point of the demo' }
      : { group: 'safety', name: 'INTERPRETER_ENGINE', status: 'ok', message: 'the cascade checks doses before speaking' },
  );
  for (const name of CREDENTIALS) {
    out.push(env[name] ? { group: 'credentials', name, status: 'ok', message: `${name} set` } : { group: 'credentials', name, status: 'warn', message: `${name} missing`, fix: 'see .env.example' });
  }
  const listed = (env.DIAL_ALLOWLIST ?? '').split(',').filter((x) => x.trim()).length;
  out.push(
    listed
      ? { group: 'credentials', name: 'DIAL_ALLOWLIST', status: 'ok', message: `DIAL_ALLOWLIST has ${listed} number(s)` }
      : { group: 'credentials', name: 'DIAL_ALLOWLIST', status: 'warn', message: 'DIAL_ALLOWLIST is empty: outbound calls can only ring our own number', fix: 'add your test phone(s), comma-separated, to .env' },
    env.SECRETS_KEY
      ? { group: 'credentials', name: 'SECRETS_KEY', status: 'ok', message: 'SECRETS_KEY set (webhook tools can use stored secrets)' }
      : { group: 'credentials', name: 'SECRETS_KEY', status: 'warn', message: 'SECRETS_KEY missing: stored secrets cannot be read, so webhook tools fail', fix: 'set it in .env (openssl rand -base64 32)' },
    env.OTEL_EXPORTER_OTLP_ENDPOINT
      ? { group: 'services', name: 'telemetry', status: 'ok', message: 'telemetry configured' }
      : { group: 'services', name: 'telemetry', status: 'warn', message: 'telemetry is off: no metrics, which is not the same as no traffic', fix: 'set OTEL_EXPORTER_OTLP_ENDPOINT and pnpm otel:up' },
    // A model request spends credits; the API never makes one on its own. `pnpm preflight` does.
    { group: 'models', name: 'inference', status: 'unchecked', message: 'model access is not probed from the API', fix: 'run pnpm preflight to spend one request on a probe' },
  );
  return out;
}

export async function health(desk: Desk, env: NodeJS.ProcessEnv, now = Date.now()) {
  const [services, open, unanswered, workers] = await Promise.all([
    desk.probe(),
    desk.open().catch(() => undefined),
    desk.unansweredRooms().catch(() => null),
    desk.workers().catch(() => undefined),
  ]);
  const byState: Record<string, number> = {};
  for (const c of open ?? []) byState[c.state] = (byState[c.state] ?? 0) + 1;
  return {
    ok: services.postgres.status === 'up' && services.redis.status === 'up' && services.livekit.status === 'up',
    checkedAt: new Date(now).toISOString(),
    services: { ...services, telemetry: { status: env.OTEL_EXPORTER_OTLP_ENDPOINT ? 'configured' : 'off' } },
    calls: open ? { open: open.length, degraded: byState.degraded ?? 0, byState } : null,
    unansweredRooms: unanswered,
    workers: workers ? { count: workers.length, draining: workers.filter((w) => w.drainingSince).length } : null,
  };
}

export async function preflight(desk: Desk, env: NodeJS.ProcessEnv, now = Date.now()) {
  const services = await desk.probe();
  const checks: Check[] = [
    ...envChecks(env),
    ...(['postgres', 'redis', 'livekit'] as const).map(
      (name): Check =>
        services[name].status === 'up'
          ? { group: 'services', name, status: 'ok', message: `${name} answering (${services[name].ms} ms)` }
          : { group: 'services', name, status: 'block', message: `${name} not answering`, fix: 'start Docker Desktop, then pnpm db:up and pnpm dev' },
    ),
  ];
  const problems = checks.filter((c) => c.status === 'warn' || c.status === 'block').length;
  return { ok: !checks.some((c) => c.status === 'block'), problems, checkedAt: new Date(now).toISOString(), checks };
}
