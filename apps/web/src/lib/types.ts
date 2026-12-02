/**
 * Every shape the browser gets from the API. Existing routes are typed from apps/api/src; Phase 2
 * routes and fields are typed from docs/ui-spec.json (newApi) and are optional or may 404 until the
 * back end lands. Never add a phone number field: the API never returns one, and neither does the demo.
 */
import type { CallState } from '@desk/domain';
import type { Lang } from '@desk/domain';
import type { Pack, PackBody, ToolSpec } from '@desk/packs';

export type { CallState, Pack, PackBody, ToolSpec };

export type Direction = 'inbound' | 'outbound';
export type Speaker = 'caller' | 'operator';

export interface Brief {
  reason: string;
  /** ISO 639 code from the AI, or 'und' when it could not tell. */
  language: string;
  facts: string[];
  openQuestions: string[];
  /** The pack's own fields, labelled (packages/domain/src/events.ts). Absent before packs had them. */
  details?: Array<{ label: string; value: string }>;
}

/** Phase 2: the outbound job behind an outbound call. */
export interface CallOutboundLink {
  jobId: string;
  label: string;
  reason: string;
  language: string;
  attempt: number;
  maxAttempts: number;
}

/** apps/api/src/desk.ts CallSummary, plus the Phase 2 additions (optional: hidden until sent, never faked). */
export interface CallSummary {
  id: string;
  direction: Direction;
  state: CallState;
  brief: Brief | null;
  operatorId: string | null;
  /** The holder's name (older APIs and ?demo may not send it): show it, fall back to the id. */
  operatorName?: string | null;
  bridgeAttempt: number;
  /** A replacement standing by during a planned handover. */
  pendingAttempt: number | null;
  endReason: string | null;
  createdAt: string;
  updatedAt: string;
  /** The pack version this call uses, start to finish. */
  pack: { id: string; version: number } | null;
  // Phase 2 (newApi):
  lastAttempt?: number;
  offeredAt?: string | null;
  offerRound?: number;
  outbound?: CallOutboundLink | null;
  identityConfirmed?: boolean;
  endedAt?: string | null;
  durationMs?: number | null;
  /** Increases with every accepted event: a newer summary of the same call has a higher version. */
  version?: number;
}

export interface ClaimOk {
  status: 'ok';
  call: CallSummary;
  url: string;
  token: string;
}
export interface ClaimConflict {
  status: 'conflict';
  call: CallSummary;
  reason: string;
}

export interface CallHistoryQuery {
  state?: CallState;
  direction?: Direction;
  operatorId?: string;
  endReason?: string;
  packId?: string;
  /** A version number, or 'clinic@7' / 'clinic:7' to pin the pack too. */
  packVersion?: number | string;
  /** Page size, 1..200 (API default 50). */
  limit?: number;
  /** ISO date-times, API clock. */
  from?: string;
  to?: string;
  cursor?: string;
}
export interface CallPage {
  calls: CallSummary[];
  nextCursor: string | null;
}

/** Phase 2: GET /api/calls/:id/events. No raw event_id, ever. */
export interface CallEventRow {
  seq: number;
  type: string;
  /** Built from type and seq by the API, safe to show. */
  displayId: string;
  accepted: boolean;
  rejectReason: string | null;
  occurredAt: string;
  recordedAt: string;
  /** Structured payload. brief/facts only with ?detail=1; callback phone reduced to phoneLast4. */
  fields: Record<string, unknown>;
  /** The event holds health details (a brief, facts, or a phone), shown or not: keep it behind 'Contains health details'. */
  hasDetail: boolean;
}

/** Phase 2: GET /api/calls/:id/tool-calls. Argument values are never stored. */
export interface ToolCallRow {
  tool: string;
  argNames: string[];
  ok: boolean;
  reason: string | null;
  durationMs: number;
  recordedAt: string;
}

/** One finished caption line, as kept by the API (GET /api/calls/:id/transcript). */
export interface TranscriptLine {
  /**
   * `${attempt}:${n}`: a source line and its translation (or blocked/flag note) share it.
   * `intake:${job}:${n}`: one turn of the conversation with the AI intake, before the handoff.
   */
  captionId: string;
  /** 'ai': the AI intake. */
  speaker: 'caller' | 'operator' | 'ai';
  kind: 'source' | 'translation' | 'blocked' | 'flag';
  language: string;
  text: string;
  voice: number | null;
  recordedAt: string;
}

/** One read, deletion or expiry of a call's transcript (GET /api/calls/:id/transcript/access). */
export interface TranscriptAccess {
  /** The operator account; 'retention' for an expiry. */
  actor: string;
  action: 'read' | 'deleted' | 'expired';
  lines: number;
  at: string;
}

export const STAGES = ['stt', 'commit', 'llm', 'tts', 'queue'] as const;
export type StageName = (typeof STAGES)[number];
export type StageMedians = Record<StageName | 'total', number | null>;
export interface StageRow {
  /** 'caller' | 'operator' as recorded by the interpreter. */
  direction: Speaker | string;
  stage: StageName | 'total' | string;
  ms: number;
  recordedAt: string;
}
/** GET /api/calls/:id/stages (apps/api/src/desk.ts StageReport). Keys of medians/p95 are directions; may be empty. */
export interface CallStages {
  rows: StageRow[];
  medians: Partial<Record<Speaker, StageMedians>> & Record<string, StageMedians>;
  p95: Partial<Record<Speaker, StageMedians>> & Record<string, StageMedians>;
}

/** Phase 2: GET /api/callbacks. The full phone is never returned. */
export interface CallbackRequest {
  seq: number;
  callId: string;
  requestedAt: string;
  /** The caller's own words, as said to the AI. */
  when: string;
  language: string | null;
  phoneLast4: string;
  status: 'open' | 'done';
  doneAt: string | null;
}

export type OutboundStatusCode = 'due' | 'deferred' | 'retry_scheduled' | 'dispatch_retrying' | 'calling' | 'done' | 'failed' | 'blocked';
/** A key of the job's pack's outbound reasons ('appointment_reminder' for the clinic). */
export type OutboundReason = string;

/** GET /api/outbound (apps/api/src/outbound.ts OutboundJob) plus Phase 2 fields. Never a phone. */
export interface OutboundJob {
  id: string;
  label: string;
  /** Stored status: queued | calling | done | failed | blocked. A deferral stays 'queued' with an outcome. */
  status: string;
  attempts: number;
  /** A dial outcome (human, voicemail, no_answer, ...) or a gate reason ('on the do-not-call list'). */
  outcome: string | null;
  callId: string | null;
  room: string | null;
  callState: CallState | null;
  endReason: string | null;
  notBefore: string;
  // Phase 2:
  reason?: OutboundReason | string;
  language?: Lang;
  usState?: string | null;
  maxAttempts?: number;
  dialedAt?: string | null;
  statusCode?: OutboundStatusCode;
}

export type GateRule = 'allowlist' | 'dnc' | 'consent' | 'timezone' | 'window';
export type GateVerdict = 'pass' | 'block' | 'defer' | 'unchecked';
/** Phase 2: GET /api/outbound/:jobId. */
export interface OutboundJobDetail extends OutboundJob {
  gate: Record<GateRule, GateVerdict>;
  calls: CallSummary[];
}

export interface QueueOutboundBody {
  label: string;
  /** Sent once, never stored in the page after submit. */
  phone: string;
  language: Lang;
  usState: string | null;
  consent: boolean;
  doNotCall: boolean;
  reason: OutboundReason;
  /** The pack its calls use; absent for the desk's. */
  packId?: string;
}
export interface QueueOutboundOk {
  jobId: string;
}

/** Phase 2: GET /api/config. Non-secret values only. */
export interface DeskConfig {
  deskPack: string;
  simDial: boolean;
  outboundConfigured: boolean;
  allowlistCount: number;
  webhookHosts: string[];
  secretsStoreReady: boolean;
  features: { history: boolean; callbacks: boolean; ops: boolean };
  /** CALL_RECORDER=1: let the hidden local recorder (apps/recorder/src/recorder.ts) hear this operator's mic. */
  recorder?: boolean;
  /** Set while workers or preflight report that models refuse for credits or quota; it expires. */
  inference?: { status: 'credits_exhausted'; source: 'worker' | 'preflight'; at: string; detail: string | null } | null;
}
export type FeatureName = keyof DeskConfig['features'];

/** apps/api/src/packs.ts PackSummary. */
export interface PackSummary {
  id: string;
  name: string;
  /** The newest published version (what editors build on). */
  activeVersion: number;
  /** What new calls get: the last version whose eval passed. Null while not enabled; absent in demo mode. */
  liveVersion?: number | null;
  versions: number;
  updatedAt: string;
  /** May take calls (a route, an outbound job): set once its eval passed. */
  enabled?: boolean;
  enabledAt?: string | null;
}
export interface PackVersionInfo {
  version: number;
  note: string | null;
  createdAt: string;
  /** The newest published (or rolled-back-to) version. */
  active: boolean;
  /** New calls get this one. Absent in demo mode, where the active version is live. */
  live?: boolean;
}
export interface PublishPackBody {
  body: unknown;
  note?: string;
  /** Phase 2: 409 when the active or latest version moved since this one. */
  baseVersion?: number;
}
export interface PublishPackOk {
  version: number;
  /** The version calls get now: `version` once its eval passed, else the previous one. Absent in demo mode. */
  live?: number | null;
}
export interface PublishPackConflict {
  error?: string;
  activeVersion: number;
  latestVersion: number;
}
export interface PackIssues {
  error?: string;
  issues: string[];
}

/** apps/api/src/secrets.ts SecretInfo. Names, dates and counts only. */
export interface SecretInfo {
  name: string;
  createdAt: string;
  rotatedAt: string;
  /** Retrievals by workers in the last 24 hours. */
  recentUses: number;
}
/** Phase 2: create must not overwrite, replace must not create (412 otherwise). */
export type SecretWriteMode = 'create' | 'replace' | 'any';

// Admin routes (apps/api/src/admin.ts; behind ADMIN_TOKEN via x-admin-token, not under /api).
export type CheckStatus = 'ok' | 'warn' | 'block' | 'unchecked';
/** One readiness check (apps/api/src/admin.ts Check). Presence only, never a value. */
export interface HealthCheck {
  group: 'switches' | 'safety' | 'credentials' | 'services' | 'models';
  /** The env var or service name ('SIM_DIAL', 'postgres', 'inference'). */
  name: string;
  status: CheckStatus;
  message: string;
  fix?: string;
}
export interface ServiceProbe {
  status: 'up' | 'down';
  ms: number;
}
/** GET /admin/health. */
export interface AdminHealth {
  ok: boolean;
  checkedAt: string;
  services: { postgres: ServiceProbe; redis: ServiceProbe; livekit: ServiceProbe & { rooms?: number }; telemetry: { status: 'configured' | 'off' } };
  calls: { open: number; degraded: number; byState: Record<string, number> } | null;
  unansweredRooms: number | null;
  workers: { count: number; draining: number } | null;
  /**
   * Not sent by the API yet (spec S17: last Inference probe). Present in the demo fixtures; the desk-wide
   * 'credits used up' band shows only when this or a preflight 'models' check says so.
   */
  inference?: { status: 'ok' | 'credits_exhausted' | 'refused' | 'unknown'; lastProbeAt: string | null; lastResult: string | null };
}
/** POST /admin/preflight. */
export interface PreflightResult {
  ok: boolean;
  problems: number;
  checkedAt: string;
  checks: HealthCheck[];
}
/** GET /admin/workers (apps/api/src/desk.ts WorkerInfo). */
export interface WorkerInfo {
  id: string;
  role: string;
  slots: number | null;
  load: number | null;
  drainingSince: string | null;
  /** The worker's own last report, or null when known only from heartbeats. */
  reportedAt: string | null;
  calls: Array<{ callId: string; attempt: number; role: 'interpreter' | 'standby' }>;
}
/** POST /admin/workers/:id/drain. */
export interface DrainResult {
  workerId: string;
  drainingSince: string | null;
}

// LiveKit data topics (existing: captions, metrics; Phase 2: guard, session, playback).
export type CaptionKind = 'interim' | 'source' | 'translation' | 'blocked' | 'flag';
export interface CaptionMessage {
  /** `${attempt}:${n}` from the interpreter (apps/interpreter/src/topics.ts); the interim line is `${attempt}:0`. */
  id: string;
  speaker: Speaker;
  kind: CaptionKind;
  text: string;
  language?: string;
  voice?: number;
}
/** 'numbers', 'units', 'negation', or a name from the call's pack: its term label ('medication') or an identifier ('claim number'). */
export type GuardReasonKind = string;
export interface GuardReason {
  kind: GuardReasonKind;
  heard: string[];
  translated: string[];
}
export interface GuardMessage {
  /** Same `${attempt}:${n}` form as CaptionMessage.id. */
  captionId: string;
  attempt: number;
  direction: Speaker;
  outcome: 'voiced' | 'retried' | 'held' | 'empty';
  kind: 'before' | 'after' | 's2s' | null;
  reasons: GuardReason[];
}
export interface SessionMessage {
  engine: 'cascade' | 's2s';
  mode: 'translating' | 'passthrough' | 'tone';
  attempt: number;
  callerLanguage: string | null;
  guard: boolean;
  diarize: boolean;
}
export interface PlaybackMessage {
  captionId: string;
  phase: 'queued' | 'playing' | 'played';
}
