/**
 * Synthetic data for the demo mode, covering every state in docs/ui-spec.json. All names, calls and
 * jobs are invented; there are no phone numbers anywhere (callbacks carry only a last-4, as the API will).
 * Times are relative to page load so timers read like the storyboard ('open 4:12').
 */
import { BUILT_IN } from '@desk/packs';
import type {
  AdminHealth,
  CallbackRequest,
  CallEventRow,
  CallStages,
  CallSummary,
  DeskConfig,
  HealthCheck,
  OutboundJob,
  OutboundJobDetail,
  PackBody,
  PackVersionInfo,
  SecretInfo,
  StageMedians,
  ToolCallRow,
  ToolSpec,
  WorkerInfo,
} from '../types.ts';
import type { DemoScenario } from './mode.ts';

const T0 = Date.now();
export const ago = (ms: number) => new Date(T0 - ms).toISOString();
export const ahead = (ms: number) => new Date(T0 + ms).toISOString();
const s = 1000;
const min = 60 * s;
const h = 60 * min;

/** Stable synthetic ids. The first 8 characters are what the UI shows. */
export const DEMO_IDS = {
  metformin: '5c1e7a90-2b4d-4f6e-9a01-0c3d2e1f4a10',
  reschedule: '8d2f6b11-7c3e-4a5d-8b02-1d4e3f2a5b21',
  unknownLanguage: '2a9c4e32-6d1f-4b7e-9c03-2e5f4a3b6c32',
  aiInbound: 'b7e3d143-5e2a-4c8f-8d04-3f6a5b4c7d43',
  aiOutbound: 'c4f8e254-4f3b-4d9a-9e05-4a7b6c5d8e54',
  otherLive: 'd1a9f365-3a4c-4eab-8f06-5b8c7d6e9f65',
  otherHandover: 'e6b2a476-2b5d-4fbc-9a07-6c9d8e7fa076',
  otherDegraded: 'f3c7b587-1c6e-4acd-8b08-7dae9f8ab187',
  dialing: '0a4d8c98-0d7f-4bde-9c09-8ebfa09bc298',
  mineBridging: '1e5a9da9-9e8a-4cef-8d10-9fcab1acd3a9',
  // History (ended)
  hungUp: '3f9a1c22-4b8e-4d1a-9f11-a0dbc2bde4ba',
  voicemail: 'c81d0e55-5c9f-4e2b-8a12-b1ecd3cef5cb',
  fromDesk: '7b04e1d9-6daa-4f3c-9b13-c2fde4dfa6dc',
  dialTimeout: 'a2e9f310-7ebb-4a4d-8c14-d3aef5eab7ed',
  aiEnded: '4d6b2e77-8fcc-4b5e-9d15-e4bfa6fbc8fe',
} as const;

// ---- Packs ----

const clinic = BUILT_IN.clinic!;
const clone = <T>(v: T): T => structuredClone(v);

const checkAppointment = (secret: string): ToolSpec => ({
  name: 'check_appointment',
  description: 'Look up the caller’s next appointment by date of birth, to confirm or move it. Use it only after the caller asked about an appointment.',
  parameters: {
    type: 'object',
    properties: { date_of_birth: { type: 'string' }, reason: { type: 'string' } },
    required: ['date_of_birth'],
    additionalProperties: false,
  },
  phases: ['intake'],
  effect: 'read',
  timeoutMs: 4000,
  enabled: true,
  handler: { kind: 'webhook', url: 'https://hooks.riverside-demo.test/appointments', secret, auth: 'hmac' },
});
const labLookup: ToolSpec = {
  name: 'lab_lookup',
  description: 'Check whether lab results are ready for the caller, without reading any values. Use it when the caller asks about results.',
  parameters: { type: 'object', properties: { date_of_birth: { type: 'string' } }, required: ['date_of_birth'] },
  phases: ['intake', 'waiting'],
  effect: 'read',
  timeoutMs: 9000,
  enabled: false,
  handler: { kind: 'webhook', url: 'http://localhost:9100/labs', secret: 'lab-hook', auth: 'bearer' },
};

function packBody(version: number): PackBody {
  const b = clone(clinic);
  if (version >= 5 && version < 7) b.tools.push(checkAppointment('old-claims-hook'));
  if (version >= 7) b.tools.push(checkAppointment('claims-hook'), clone(labLookup));
  if (version >= 7) b.intake.waiting = 'Thanks for waiting. Someone from the clinic will be with you shortly.';
  if (version >= 8) b.intake.greeting = b.intake.greeting.map((g) => (g.language === 'es' ? { ...g, text: 'Si prefiere español, hable en español.' } : g));
  return b;
}

const VERSION_NOTES: Record<number, string | null> = {
  1: 'built-in',
  2: null,
  3: 'calmer waiting line',
  4: null,
  5: 'older webhook',
  6: 'glossary: warfarin forms',
  7: 'shorter waiting line',
  8: 'Spanish greeting reworded',
};

export interface DemoPackVersion {
  info: PackVersionInfo;
  body: PackBody;
}
export interface DemoPack {
  id: string;
  versions: DemoPackVersion[];
  activeVersion: number;
}

function makePacks(): DemoPack[] {
  const versions: DemoPackVersion[] = [];
  for (let v = 1; v <= 8; v++) {
    versions.push({
      info: { version: v, note: VERSION_NOTES[v] ?? null, createdAt: ago((9 - v) * 26 * h), active: v === 8 },
      body: packBody(v),
    });
  }
  return [{ id: 'clinic', versions, activeVersion: 8 }];
}

// ---- Calls ----

const brief = (reason: string, language: string, facts: string[], openQuestions: string[] = []) => ({ reason, language, facts, openQuestions });

const call = (p: Partial<CallSummary> & Pick<CallSummary, 'id' | 'state'>): CallSummary => ({
  direction: 'inbound',
  brief: null,
  operatorId: null,
  bridgeAttempt: 0,
  pendingAttempt: null,
  endReason: null,
  createdAt: ago(2 * min),
  updatedAt: ago(10 * s),
  pack: { id: 'clinic', version: 8 },
  lastAttempt: p.bridgeAttempt ?? 0,
  offeredAt: null,
  offerRound: 0,
  outbound: null,
  endedAt: null,
  durationMs: null,
  version: 1,
  ...p,
});

const TWENTY_FACTS = [
  'Calling about her father’s warfarin',
  'He takes warfarin 5 mg every evening',
  'Missed last night’s dose',
  'Took 2 tablets this morning to catch up',
  'INR test was 2 weeks ago',
  'Result was 2.8, she thinks',
  'He bruised his arm yesterday',
  'No bleeding from the gums',
  'Also takes lisinopril 10 mg',
  'And metformin 500 mg twice a day',
  'Started amoxicillin on Monday',
  'Amoxicillin 500 mg three times a day',
  'Prescribed by a walk-in clinic',
  'He is 78',
  'Lives alone',
  'She visits every morning',
  'Pharmacy is on Main Street',
  'Has his pill organizer with him',
  'Wants to know if the antibiotic interacts',
  'Asked whether to skip tonight’s dose',
];

function makeOpenCalls(scenario: DemoScenario): CallSummary[] {
  if (scenario === 'empty') return [];
  return [
    call({
      id: DEMO_IDS.metformin,
      state: 'offered',
      createdAt: ago(4 * min + 12 * s),
      updatedAt: ago(42 * s),
      offeredAt: ago(42 * s),
      offerRound: 1,
      pack: { id: 'clinic', version: 7 },
      brief: brief(
        'Asking about her metformin dose after a new prescription',
        'es',
        ['Prescribed metformin 500 mg twice a day', 'Started on Monday', 'Feels dizzy after the evening dose', 'Has the bottle with her'],
        ['Whether she took a second evening dose', 'Pharmacy name'],
      ),
    }),
    call({
      id: DEMO_IDS.reschedule,
      direction: 'outbound',
      state: 'offered',
      createdAt: ago(2 * min + 5 * s),
      updatedAt: ago(20 * s),
      offeredAt: ago(20 * s),
      offerRound: 1,
      identityConfirmed: false,
      outbound: { jobId: 'job-0004', label: 'Jorge Méndez', reason: 'appointment_reminder', language: 'en', attempt: 1, maxAttempts: 3 },
      brief: brief('Wants to move Thursday 10 am appointment', 'en', ['Cannot come on Thursday', 'Prefers a morning next week']),
    }),
    call({
      id: DEMO_IDS.unknownLanguage,
      state: 'offered',
      createdAt: ago(1 * min + 30 * s),
      updatedAt: ago(15 * s),
      offeredAt: ago(15 * s),
      offerRound: 2,
      brief: brief('Caller asked for a person; language not clear', 'und', ['Mentioned insulina']),
    }),
    call({ id: DEMO_IDS.aiInbound, state: 'ai_active', createdAt: ago(48 * s), updatedAt: ago(40 * s) }),
    call({
      id: DEMO_IDS.aiOutbound,
      direction: 'outbound',
      state: 'ai_active',
      createdAt: ago(1 * min + 10 * s),
      updatedAt: ago(55 * s),
      identityConfirmed: false,
      outbound: { jobId: 'job-0001', label: 'Marisol Ortega', reason: 'appointment_reminder', language: 'es', attempt: 1, maxAttempts: 3 },
    }),
    call({
      id: DEMO_IDS.otherLive,
      state: 'live',
      operatorId: 'maria.p',
      bridgeAttempt: 2,
      lastAttempt: 2,
      createdAt: ago(9 * min),
      updatedAt: ago(3 * min),
      pack: { id: 'clinic', version: 6 },
      brief: brief('Lab results question', 'es', ['Had blood drawn on Tuesday']),
    }),
    call({
      id: DEMO_IDS.otherHandover,
      state: 'live',
      operatorId: 'luis.r',
      bridgeAttempt: 1,
      pendingAttempt: 2,
      lastAttempt: 2,
      createdAt: ago(14 * min),
      updatedAt: ago(5 * s),
      brief: brief('Refill for lisinopril', 'es', ['Lisinopril 10 mg once a day', 'Two tablets left']),
    }),
    call({
      id: DEMO_IDS.otherDegraded,
      state: 'degraded',
      operatorId: 'luis.r',
      bridgeAttempt: 3,
      lastAttempt: 3,
      createdAt: ago(11 * min),
      updatedAt: ago(6 * s),
      brief: brief('Ibuprofen with a new prescription', 'es', ['Takes ibuprofeno 400 mg']),
    }),
    call({ id: DEMO_IDS.dialing, direction: 'outbound', state: 'dialing', createdAt: ago(12 * s), updatedAt: ago(12 * s),
      outbound: { jobId: 'job-0003', label: 'Ana Belén Cruz', reason: 'lab_results_ready', language: 'es', attempt: 2, maxAttempts: 3 } }),
    call({
      id: DEMO_IDS.mineBridging,
      state: 'bridging',
      operatorId: 'dana.k',
      bridgeAttempt: 1,
      lastAttempt: 1,
      createdAt: ago(6 * min),
      updatedAt: ago(8 * s),
      brief: brief('Warfarin dose after a missed evening', 'es', TWENTY_FACTS, ['Current INR', 'Who prescribed the antibiotic']),
    }),
  ];
}

const ended = (p: Partial<CallSummary> & Pick<CallSummary, 'id' | 'endReason' | 'createdAt' | 'durationMs'>): CallSummary =>
  call({
    state: 'ended',
    endedAt: new Date(Date.parse(p.createdAt) + (p.durationMs ?? 0)).toISOString(),
    updatedAt: new Date(Date.parse(p.createdAt) + (p.durationMs ?? 0)).toISOString(),
    ...p,
  });

function makeHistory(scenario: DemoScenario): CallSummary[] {
  if (scenario === 'empty') return [];
  return [
    ended({ id: DEMO_IDS.hungUp, endReason: 'caller', operatorId: 'dana.k', bridgeAttempt: 3, lastAttempt: 3, createdAt: ago(2 * h + 5 * min), durationMs: 8 * min + 14 * s, pack: { id: 'clinic', version: 7 },
      brief: brief('Metformin dose after a new prescription', 'es', ['Prescribed metformin 500 mg twice a day', 'Bottle reads 850 mg'], ['Pharmacy name']) }),
    ended({ id: DEMO_IDS.voicemail, direction: 'outbound', endReason: 'voicemail_left', createdAt: ago(2 * h + 17 * min), durationMs: 41 * s, pack: { id: 'clinic', version: 7 } }),
    ended({ id: DEMO_IDS.fromDesk, endReason: 'operator', operatorId: 'luis.r', bridgeAttempt: 1, lastAttempt: 1, createdAt: ago(2 * h + 32 * min), durationMs: 5 * min + 2 * s, pack: { id: 'clinic', version: 6 },
      brief: brief('Insulin storage while travelling', 'es', ['Uses insulina twice a day']) }),
    ended({ id: DEMO_IDS.dialTimeout, direction: 'outbound', endReason: 'dial_timeout', createdAt: ago(2 * h + 49 * min), durationMs: 60 * s, pack: { id: 'clinic', version: 6 } }),
    ended({ id: DEMO_IDS.aiEnded, endReason: 'agent_ended', createdAt: ago(3 * h + 12 * min), durationMs: 2 * min + 30 * s, pack: { id: 'clinic', version: 6 },
      brief: brief('Opening hours', 'en', ['Asked about Saturday hours']) }),
  ];
}

const ev = (seq: number, type: string, minutesIn: number, base: string, fields: Record<string, unknown> = {}, rejectReason: string | null = null): CallEventRow => {
  const at = new Date(Date.parse(base) + minutesIn * min).toISOString();
  const hasDetail = 'factsCount' in fields || 'phoneLast4' in fields || type === 'person_requested' || type === 'details_added';
  return { seq, type, displayId: `${type}-${seq}`, accepted: rejectReason === null, rejectReason, occurredAt: at, recordedAt: at, fields, hasDetail };
};

function makeEvents(): Record<string, CallEventRow[]> {
  const b = ago(2 * h + 5 * min);
  return {
    [DEMO_IDS.hungUp]: [
      ev(1, 'ai_joined', 0, b),
      ev(2, 'person_requested', 1.2, b, { factsCount: 1 }),
      ev(3, 'details_added', 1.6, b, { factsCount: 2 }),
      ev(4, 'claimed', 1.9, b, { operatorId: 'dana.k' }),
      ev(5, 'bridge_requested', 1.9, b, { attempt: 1 }),
      ev(6, 'bridge_ready', 2.0, b, { attempt: 1 }),
      ev(7, 'bridge_lost', 4.1, b, { attempt: 1 }),
      ev(8, 'bridge_ready', 4.15, b, { attempt: 1 }, 'bridge_ready is not allowed while degraded'),
      ev(9, 'bridge_requested', 4.2, b, { attempt: 2 }),
      ev(10, 'bridge_ready', 4.3, b, { attempt: 2 }),
      ev(11, 'callback_requested', 5.0, b, { phoneLast4: '0142', when: 'mañana por la tarde' }, 'callback_requested is not allowed while live'),
      ev(12, 'bridge_lost', 6.5, b, { attempt: 2 }),
      ev(13, 'bridge_requested', 6.55, b, { attempt: 3 }),
      ev(14, 'bridge_ready', 6.7, b, { attempt: 3 }),
      ev(15, 'hangup', 8.23, b, { reason: 'caller' }),
    ],
  };
}

function makeToolCalls(): Record<string, ToolCallRow[]> {
  const b = Date.parse(ago(2 * h + 5 * min));
  const at = (m: number) => new Date(b + m * min).toISOString();
  return {
    [DEMO_IDS.hungUp]: [
      { tool: 'set_language', argNames: ['language'], ok: true, reason: null, durationMs: 3, recordedAt: at(0.3) },
      { tool: 'check_appointment', argNames: ['date_of_birth'], ok: false, reason: 'timed out after 4000 ms', durationMs: 4000, recordedAt: at(0.8) },
      { tool: 'request_person', argNames: ['reason', 'facts', 'openQuestions'], ok: true, reason: null, durationMs: 41, recordedAt: at(1.2) },
      { tool: 'add_details', argNames: ['facts'], ok: true, reason: null, durationMs: 22, recordedAt: at(1.6) },
    ],
    [DEMO_IDS.voicemail]: [],
  };
}

const medians = (stt: number, commit: number, llm: number, tts: number, queue: number): StageMedians => ({ stt, commit, llm, tts, queue, total: stt + commit + llm + tts + queue });

function makeStages(): Record<string, CallStages> {
  const b = Date.parse(ago(2 * h + 3 * min));
  const rows: CallStages['rows'] = [];
  for (let i = 0; i < 6; i++) {
    const direction = i % 2 ? 'operator' : 'caller';
    const at = new Date(b + i * 40 * s).toISOString();
    for (const [stage, ms] of [['stt', 240 + i * 10], ['commit', 380], ['llm', 520 + i * 30], ['tts', 310], ['queue', i === 4 ? 600 : 0]] as const)
      rows.push({ direction, stage, ms, recordedAt: at });
  }
  return {
    [DEMO_IDS.hungUp]: {
      rows,
      medians: { caller: medians(250, 380, 560, 310, 0), operator: medians(260, 380, 590, 310, 0) },
      p95: { caller: medians(290, 420, 680, 350, 600), operator: medians(300, 430, 720, 360, 300) },
    },
  };
}

function makeCallbacks(scenario: DemoScenario): CallbackRequest[] {
  if (scenario === 'empty') return [];
  // Accepted requests only, as GET /api/callbacks: the hungUp call's callback_requested (seq 11) was
  // refused while live, so it is in that call's timeline but not here.
  return [
    { seq: 4, callId: DEMO_IDS.aiEnded, requestedAt: ago(3 * h + 10 * min), when: 'after 5 pm today', language: 'en', phoneLast4: '0187', status: 'open', doneAt: null },
    { seq: 6, callId: DEMO_IDS.fromDesk, requestedAt: ago(26 * h), when: 'el lunes', language: 'es', phoneLast4: '0119', status: 'done', doneAt: ago(20 * h) },
  ];
}

// ---- Outbound ----

const job = (p: Partial<OutboundJob> & Pick<OutboundJob, 'id' | 'label' | 'status' | 'statusCode'>): OutboundJob => ({
  attempts: 1,
  outcome: null,
  callId: null,
  room: null,
  callState: null,
  endReason: null,
  notBefore: ago(10 * min),
  reason: 'appointment_reminder',
  language: 'es',
  usState: 'NY',
  maxAttempts: 3,
  dialedAt: null,
  ...p,
});

function makeJobs(scenario: DemoScenario): OutboundJob[] {
  if (scenario === 'empty') return [];
  return [
    job({ id: 'job-0001', label: 'Marisol Ortega', status: 'calling', statusCode: 'calling', callId: DEMO_IDS.aiOutbound, room: 'call-out-7d1c', callState: 'ai_active', dialedAt: ago(70 * s) }),
    job({ id: 'job-0002', label: 'Tomás Rivera', status: 'queued', statusCode: 'deferred', attempts: 0, usState: 'TX', outcome: 'outside the calling window in TX', notBefore: ahead(9 * h) }),
    job({ id: 'job-0003', label: 'Ana Belén Cruz', status: 'queued', statusCode: 'retry_scheduled', attempts: 2, outcome: 'no_answer', reason: 'lab_results_ready', notBefore: ahead(25 * min), usState: 'FL' }),
    job({ id: 'job-0004', label: 'Jorge Méndez', status: 'done', statusCode: 'done', outcome: 'human', language: 'en', callId: DEMO_IDS.reschedule, room: 'call-out-3b9e', callState: 'offered' }),
    job({ id: 'job-0005', label: 'Lucía Paredes', status: 'done', statusCode: 'done', outcome: 'voicemail', callId: DEMO_IDS.voicemail, room: 'call-out-a04f', callState: 'ended', endReason: 'voicemail_left' }),
    job({ id: 'job-0006', label: 'Rafael Soto', status: 'failed', statusCode: 'failed', attempts: 3, outcome: 'no_answer', usState: 'CA' }),
    job({ id: 'job-0007', label: 'Elena Ruiz', status: 'blocked', statusCode: 'blocked', attempts: 0, outcome: 'on the do-not-call list' }),
    job({ id: 'job-0008', label: 'Pablo Ibáñez', status: 'blocked', statusCode: 'blocked', attempts: 0, outcome: 'no consent to be called', reason: 'lab_results_ready' }),
    job({ id: 'job-0009', label: 'Inés Navarro', status: 'queued', statusCode: 'dispatch_retrying', attempts: 1, outcome: 'dispatch_failed', notBefore: ago(5 * s), usState: 'IL' }),
  ];
}

export function jobDetail(j: OutboundJob, calls: CallSummary[]): OutboundJobDetail {
  const blockedBy = j.statusCode === 'blocked' ? (j.outcome?.includes('do-not-call') ? 'dnc' : j.outcome?.includes('consent') ? 'consent' : 'allowlist') : null;
  const order = ['allowlist', 'dnc', 'consent', 'timezone', 'window'] as const;
  const gate = Object.fromEntries(order.map((r) => [r, 'unchecked'])) as OutboundJobDetail['gate'];
  if (j.statusCode === 'due' || j.attempts > 0 || j.statusCode === 'deferred' || blockedBy) {
    for (const r of order) {
      if (blockedBy === r) {
        gate[r] = 'block';
        break;
      }
      if (j.statusCode === 'deferred' && r === 'window') {
        gate[r] = 'defer';
        break;
      }
      gate[r] = 'pass';
    }
  }
  return { ...j, gate, calls: calls.filter((c) => c.outbound?.jobId === j.id || c.id === j.callId) };
}

// ---- Secrets, config, operations ----

function makeSecrets(scenario: DemoScenario): SecretInfo[] {
  if (scenario === 'empty') return [];
  return [
    { name: 'claims-hook', createdAt: ago(8 * 24 * h), rotatedAt: ago(2 * 24 * h), recentUses: 14 },
    { name: 'lab-hook', createdAt: ago(5 * 24 * h), rotatedAt: ago(5 * 24 * h), recentUses: 0 },
  ];
}

export const DEMO_CONFIG: DeskConfig = {
  deskPack: 'clinic',
  simDial: true,
  outboundConfigured: true,
  allowlistCount: 4,
  webhookHosts: ['hooks.riverside-demo.test', 'localhost'],
  secretsStoreReady: true,
  features: { history: true, callbacks: true, ops: true },
};

function makeHealth(): AdminHealth {
  return {
    ok: true,
    checkedAt: ago(40 * s),
    services: { postgres: { status: 'up', ms: 3 }, redis: { status: 'up', ms: 1 }, livekit: { status: 'up', ms: 84 }, telemetry: { status: 'off' } },
    calls: { open: 10, degraded: 1, byState: { offered: 3, ai_active: 2, live: 2, degraded: 1, dialing: 1, bridging: 1 } },
    unansweredRooms: 0,
    workers: { count: 3, draining: 1 },
    // Not sent by the API yet; the demo shows the spec's credits-used-up state.
    inference: { status: 'credits_exhausted', lastProbeAt: ago(9 * min), lastResult: 'credit' },
  };
}

function makePreflight(): HealthCheck[] {
  return [
    { group: 'switches', name: 'SIM_DIAL', status: 'ok', message: 'SIM_DIAL off' },
    { group: 'switches', name: 'FAULT_INJECTION', status: 'ok', message: 'FAULT_INJECTION off' },
    { group: 'switches', name: 'DEBUG_TRANSCRIPTS', status: 'ok', message: 'DEBUG_TRANSCRIPTS off' },
    { group: 'switches', name: 'INTERPRETER_TEST', status: 'ok', message: 'INTERPRETER_TEST off' },
    { group: 'safety', name: 'INTERPRETER_KRISP', status: 'ok', message: 'noise isolation on' },
    { group: 'safety', name: 'INTERPRETER_ENGINE', status: 'ok', message: 'the cascade checks doses before speaking' },
    { group: 'credentials', name: 'LIVEKIT_URL', status: 'ok', message: 'LIVEKIT_URL set' },
    { group: 'credentials', name: 'INTERNAL_TOKEN', status: 'ok', message: 'INTERNAL_TOKEN set' },
    { group: 'credentials', name: 'PHONE_NUMBER', status: 'ok', message: 'PHONE_NUMBER set' },
    { group: 'credentials', name: 'SECRETS_KEY', status: 'ok', message: 'SECRETS_KEY set (webhook tools can use stored secrets)' },
    { group: 'services', name: 'telemetry', status: 'warn', message: 'telemetry is off: no metrics, which is not the same as no traffic', fix: 'set OTEL_EXPORTER_OTLP_ENDPOINT and pnpm otel:up' },
    { group: 'services', name: 'postgres', status: 'ok', message: 'postgres answering (3 ms)' },
    { group: 'services', name: 'redis', status: 'ok', message: 'redis answering (1 ms)' },
    { group: 'services', name: 'livekit', status: 'ok', message: 'livekit answering (84 ms)' },
    { group: 'models', name: 'inference', status: 'block', message: 'Inference credits are used up (last probe: "credit")', fix: 'add credits in LiveKit Cloud, then run pnpm preflight' },
  ];
}

function makeWorkers(): WorkerInfo[] {
  return [
    { id: 'w-7f3a', role: 'interpreter', slots: 4, load: 2, drainingSince: null, reportedAt: ago(1 * s), calls: [{ callId: DEMO_IDS.otherLive, attempt: 2, role: 'interpreter' }, { callId: DEMO_IDS.otherHandover, attempt: 2, role: 'standby' }] },
    { id: 'w-91c0', role: 'interpreter', slots: 4, load: 1, drainingSince: ago(11 * min), reportedAt: ago(2 * s), calls: [{ callId: DEMO_IDS.otherHandover, attempt: 1, role: 'interpreter' }] },
    { id: 'w-intake-1', role: 'intake', slots: null, load: null, drainingSince: null, reportedAt: null, calls: [] },
  ];
}

/** The whole mutable demo database. One per page load. */
export interface DemoDb {
  open: Map<string, CallSummary>;
  history: CallSummary[];
  events: Record<string, CallEventRow[]>;
  toolCalls: Record<string, ToolCallRow[]>;
  stages: Record<string, CallStages>;
  callbacks: CallbackRequest[];
  jobs: OutboundJob[];
  packs: DemoPack[];
  secrets: SecretInfo[];
  config: DeskConfig;
  health: AdminHealth;
  preflight: HealthCheck[];
  workers: WorkerInfo[];
}

export function makeDemoDb(scenario: DemoScenario): DemoDb {
  return {
    open: new Map(makeOpenCalls(scenario).map((c) => [c.id, c])),
    history: makeHistory(scenario),
    events: makeEvents(),
    toolCalls: makeToolCalls(),
    stages: makeStages(),
    callbacks: makeCallbacks(scenario),
    jobs: makeJobs(scenario),
    packs: makePacks(),
    secrets: makeSecrets(scenario),
    config: clone(DEMO_CONFIG),
    health: makeHealth(),
    preflight: makePreflight(),
    workers: makeWorkers(),
  };
}
