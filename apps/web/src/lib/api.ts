/**
 * Typed client for every API route: the ones that exist (apps/api/src/app.ts) and the Phase 2 ones
 * in docs/ui-spec.json newApi. Phase 2 functions may answer `missing: true` until the back end lands:
 * render ApiMissingState naming the route, never an error.
 *
 * With ?demo every function answers from the in-memory fixtures instead (lib/demo/transport.ts).
 */
import { type ApiResult, query, request } from './http.ts';
import type {
  AdminHealth,
  CallbackRequest,
  CallEventRow,
  CallHistoryQuery,
  CallPage,
  CallStages,
  CallSummary,
  ClaimConflict,
  ClaimOk,
  DeskConfig,
  DrainResult,
  OutboundJob,
  OutboundJobDetail,
  Pack,
  PackIssues,
  PackSummary,
  PackVersionInfo,
  PreflightResult,
  PublishPackBody,
  PublishPackConflict,
  PublishPackOk,
  QueueOutboundBody,
  QueueOutboundOk,
  SecretInfo,
  SecretWriteMode,
  ToolCallRow,
  TranscriptAccess,
  TranscriptLine,
  WorkerInfo,
} from './types.ts';

export type { ApiResult } from './http.ts';

const enc = encodeURIComponent;
type Ok = { ok: true };

// ---- Calls (exist) ----

export const getHealth = () => request<{ ok: boolean }>({ method: 'GET', path: '/api/health' });

/** Open calls (today's route). The live list comes from the event stream (lib/stream.tsx); this is a one-off read. */
export const listOpenCalls = () => request<CallSummary[]>({ method: 'GET', path: '/api/calls' });

/** 200 ok with a LiveKit join; 409 conflict with the call as it is now; 404 ended; 400 bad name. */
export const claimCall = (id: string, operatorId: string) =>
  request<ClaimOk, ClaimConflict>({ method: 'POST', path: `/api/calls/${enc(id)}/claim`, body: { operatorId } });

/** 409 {error} when this operator no longer holds the call. */
export const releaseCall = (id: string, operatorId: string) =>
  request<Ok>({ method: 'POST', path: `/api/calls/${enc(id)}/release`, body: { operatorId } });

/** Phase 2 adds 409 {error:'you do not hold this call'}. */
export const hangUpCall = (id: string, operatorId: string) =>
  request<Ok>({ method: 'POST', path: `/api/calls/${enc(id)}/hangup`, body: { operatorId } });

// ---- Calls (Phase 2) ----

/** GET /api/calls?include=ended&…: every call, newest first, cursor paginated. */
export async function listCallHistory(q: CallHistoryQuery = {}): Promise<ApiResult<CallPage>> {
  const r = await request<CallPage | CallSummary[]>({ method: 'GET', path: `/api/calls${query({ include: 'ended', ...q })}` });
  if (!r.ok) return r;
  // Today's route ignores the query and returns open calls only, as an array: that is not history.
  if (Array.isArray(r.data))
    return { ok: false, status: 404, error: 'GET /api/calls?include=ended is not available on this API yet.', body: null, missing: true, serverDate: r.serverDate };
  return r as ApiResult<CallPage>;
}

export const getCall = (id: string) => request<CallSummary>({ method: 'GET', path: `/api/calls/${enc(id)}` });

export const getCallEvents = (id: string, opts: { detail?: boolean } = {}) =>
  request<CallEventRow[]>({ method: 'GET', path: `/api/calls/${enc(id)}/events${query({ detail: opts.detail ? 1 : undefined })}` });

export const getCallToolCalls = (id: string) => request<ToolCallRow[]>({ method: 'GET', path: `/api/calls/${enc(id)}/tool-calls` });

export const getCallTranscript = (id: string) => request<TranscriptLine[]>({ method: 'GET', path: `/api/calls/${enc(id)}/transcript` });

/** Admins: delete a call's transcript on request; the deletion is logged. */
export const deleteCallTranscript = (id: string) => request<{ deleted: number }>({ method: 'DELETE', path: `/api/calls/${enc(id)}/transcript` });

/** Admins: who read, deleted or expired a call's transcript. */
export const getTranscriptAccess = (id: string) => request<TranscriptAccess[]>({ method: 'GET', path: `/api/calls/${enc(id)}/transcript/access` });

/** How many days the org keeps an ended call's transcript; admins change it. */
export const getRetention = () => request<{ transcriptDays: number }>({ method: 'GET', path: '/api/retention' });
export const setRetention = (transcriptDays: number) => request<{ transcriptDays: number }>({ method: 'PUT', path: '/api/retention', body: { transcriptDays } });

export const getCallStages = (id: string) => request<CallStages>({ method: 'GET', path: `/api/calls/${enc(id)}/stages` });

export const listCallbacks = (status: 'open' | 'done' = 'open') =>
  request<CallbackRequest[]>({ method: 'GET', path: `/api/callbacks${query({ status })}` });

export const setCallbackStatus = (seq: number, status: 'open' | 'done') =>
  request<{ status: 'open' | 'done'; doneAt: string | null }>({ method: 'PATCH', path: `/api/callbacks/${seq}`, body: { status } });

/** Phase 2: GET /api/config. Drives Planned nav rows and config cards. */
export const getConfig = () => request<DeskConfig>({ method: 'GET', path: '/api/config' });

// ---- Outbound ----

/** 400 {issues} for field errors (zod), 500 when outbound is not configured on this API. */
export const queueOutbound = (body: QueueOutboundBody) => request<QueueOutboundOk>({ method: 'POST', path: '/api/outbound', body });

/** The 50 most recently updated jobs. Returns [] when outbound is not configured. */
export const listOutboundJobs = () => request<OutboundJob[]>({ method: 'GET', path: '/api/outbound' });

/** Phase 2. */
export const getOutboundJob = (jobId: string) => request<OutboundJobDetail>({ method: 'GET', path: `/api/outbound/${enc(jobId)}` });

// ---- Packs (exist; publish baseVersion and validated activate are Phase 2) ----

export const listPacks = () => request<PackSummary[]>({ method: 'GET', path: '/api/packs' });

export const getActivePack = (id: string) => request<Pack>({ method: 'GET', path: `/api/packs/${enc(id)}` });

export const listPackVersions = (id: string) => request<PackVersionInfo[]>({ method: 'GET', path: `/api/packs/${enc(id)}/versions` });

export const getPackVersion = (id: string, version: number) =>
  request<Pack>({ method: 'GET', path: `/api/packs/${enc(id)}/versions/${version}` });

/** Always 200 with the issues; empty means it may be published. */
export const validatePack = (id: string, body: unknown) =>
  request<{ issues: string[] }>({ method: 'POST', path: `/api/packs/${enc(id)}/validate`, body: { body } });

/** A new version; live for new calls once its eval passes (`live` says which calls get). 422 {issues}; 409 {activeVersion, latestVersion} when baseVersion moved. */
export const publishPack = (id: string, body: PublishPackBody) =>
  request<PublishPackOk, PackIssues & Partial<PublishPackConflict>>({ method: 'POST', path: `/api/packs/${enc(id)}`, body });

/** Phase 2: 422 {issues} unless force. Today's API ignores force and does not validate. */
export const activatePackVersion = (id: string, version: number, opts: { force?: boolean } = {}) =>
  request<Ok & { live?: number | null }, PackIssues>({ method: 'POST', path: `/api/packs/${enc(id)}/activate`, body: { version, ...(opts.force ? { force: true } : {}) } });

// ---- Which pack takes calls: evals, enabling, and the numbers routed to it ----

export interface PackEvalRun {
  version: number;
  passed: boolean;
  cases: number;
  failures: number;
  report: Array<{ id: string; passed: boolean; why?: string }>;
  createdAt: string;
}
export interface PackRoute {
  last4: string;
  packId: string;
  updatedAt: string;
}
export const listPackEvals = (id: string) => request<PackEvalRun[]>({ method: 'GET', path: `/api/packs/${enc(id)}/evals` });
/** 409 {error} when the active version's latest eval did not pass, or there is none. */
export const enablePack = (id: string) => request<Ok>({ method: 'POST', path: `/api/packs/${enc(id)}/enable` });
export const disablePack = (id: string) => request<Ok>({ method: 'POST', path: `/api/packs/${enc(id)}/disable` });
/** Numbers as their last 4 digits only. */
export const listPackRoutes = () => request<PackRoute[]>({ method: 'GET', path: '/api/pack-routes' });
/** The number is sent once and never comes back. 409 when the pack is not enabled. */
export const setPackRoute = (number: string, packId: string) => request<Ok>({ method: 'PUT', path: '/api/pack-routes', body: { number, packId } });
export const deletePackRoute = (last4: string) => request<Ok>({ method: 'DELETE', path: `/api/pack-routes/${enc(last4)}` });

// ---- Secrets (exist; conditional writes are Phase 2) ----

/** 503 when the store is not set up (SECRETS_KEY missing). */
export const listSecrets = () => request<SecretInfo[]>({ method: 'GET', path: '/api/secrets' });

/**
 * Stores a value; it never comes back. `mode` sends If-None-Match:* (create) or If-Match:* (replace),
 * which Phase 2 answers with 412 instead of silently rotating or creating.
 */
export const putSecret = (name: string, value: string, mode: SecretWriteMode = 'any') =>
  request<Ok>({
    method: 'PUT',
    path: `/api/secrets/${enc(name)}`,
    body: { value },
    ...(mode === 'create' ? { headers: { 'if-none-match': '*' } } : mode === 'replace' ? { headers: { 'if-match': '*' } } : {}),
  });

export const deleteSecret = (name: string) => request<Ok>({ method: 'DELETE', path: `/api/secrets/${enc(name)}` });

// ---- Operations (behind ADMIN_TOKEN, sent as x-admin-token; not under /api) ----
// 503 {error} when ADMIN_TOKEN is not set on the API, 401 without the right token.

let adminToken: string | null = null;
/** Held in memory for this tab only: never written to storage, never put in a URL. */
export const setAdminToken = (token: string | null) => {
  adminToken = token && token.trim() ? token.trim() : null;
};
export const hasAdminToken = () => adminToken !== null;
const admin = () => (adminToken ? { headers: { 'x-admin-token': adminToken } } : {});

// ---- Billing and operator accounts (apps/api/src/billingRoutes.ts) ----

export interface OperatorAccount {
  id: string;
  name: string;
  orgId: string;
  createdAt?: string;
  disabledAt?: string | null;
}
export interface BillingOrg {
  id: string;
  name: string;
  packs: string[];
  operators: number;
}
export interface StatementLine {
  code: string;
  name: string;
  unit: string;
  quantity: number;
  billedUnits: number;
  unitMicros: number | null;
  per: number | null;
  amountMicros: number;
  events: number;
}
export interface Statement {
  orgId: string;
  period: string;
  lines: StatementLine[];
  totalMicros: number;
  events: number;
}
export interface UsageEventRow {
  id: number;
  eventId: string;
  orgId: string;
  code: string;
  quantity: number;
  callId: string | null;
  operatorId: string | null;
  packId: string | null;
  priceId: number | null;
  occurredAt: string;
  detail: Record<string, unknown>;
}
export interface PriceRow {
  id: number;
  code: string;
  unitMicros: number;
  per: number;
  rounding: 'exact' | 'call';
  effectiveFrom: string;
  note: string | null;
}

/** Accounts to sign in as: names only, no admin token. */
export const listOperatorAccounts = () => request<OperatorAccount[]>({ method: 'GET', path: '/api/operators' });
/** Signing in makes the account an active seat for the month (once). */
export const signInOperator = (id: string) => request<OperatorAccount>({ method: 'POST', path: `/api/operators/${enc(id)}/sign-in`, body: {} });

export const listBillingOrgs = () => request<BillingOrg[]>({ method: 'GET', path: '/admin/billing/orgs', ...admin() });
export const getStatement = (org: string, period: string) => request<Statement>({ method: 'GET', path: `/admin/billing/orgs/${enc(org)}/statement?period=${enc(period)}`, ...admin() });
export const getRecentUsage = (org: string) => request<UsageEventRow[]>({ method: 'GET', path: `/admin/billing/orgs/${enc(org)}/usage?limit=40`, ...admin() });
export const getPrices = (org: string) => request<{ current: PriceRow[]; history: PriceRow[] }>({ method: 'GET', path: `/admin/billing/orgs/${enc(org)}/prices`, ...admin() });
export const setPrice = (org: string, code: string, p: { unitMicros: number; per: number; rounding: 'exact' | 'call'; note?: string }) =>
  request<Ok>({ method: 'PUT', path: `/admin/billing/orgs/${enc(org)}/prices/${enc(code)}`, body: p, ...admin() });
export const listAllOperators = () => request<OperatorAccount[]>({ method: 'GET', path: '/admin/operators', ...admin() });
export const setOperatorDisabled = (id: string, disabled: boolean) => request<OperatorAccount>({ method: 'PATCH', path: `/admin/operators/${enc(id)}`, body: { disabled }, ...admin() });

/** The ledger as CSV. Fetched with the admin token (a link could not carry it), then saved. */
export async function downloadLedger(org: string, period: string): Promise<{ ok: true; blob: Blob } | { ok: false; error: string }> {
  const res = await fetch(`/admin/billing/orgs/${enc(org)}/ledger.csv?period=${enc(period)}`, { headers: adminToken ? { 'x-admin-token': adminToken } : {} }).catch(() => null);
  if (!res) return { ok: false, error: 'the API did not answer' };
  if (!res.ok) return { ok: false, error: `${res.status} ${await res.text().catch(() => '')}` };
  return { ok: true, blob: await res.blob() };
}

/**
 * Usage as it is recorded, for one org: server-sent events over fetch (the admin token is a header,
 * which EventSource cannot send). Returns a stop function. Reconnects after a drop.
 */
export function streamUsage(org: string, onEvent: (e: UsageEventRow) => void, onState: (live: boolean) => void): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  const run = async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        const res = await fetch(`/admin/billing/orgs/${enc(org)}/stream`, { headers: adminToken ? { 'x-admin-token': adminToken } : {}, signal: controller.signal });
        if (!res.ok || !res.body) throw new Error(String(res.status));
        onState(true);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (chunk.includes('event: usage') && data) onEvent(JSON.parse(data.slice(6)) as UsageEventRow);
          }
        }
      } catch {
        // dropped or refused: say so and try again shortly
      }
      onState(false);
      if (!stopped) await new Promise((r) => setTimeout(r, 3000));
    }
  };
  void run();
  return () => {
    stopped = true;
    controller?.abort();
  };
}

export const getAdminHealth = () => request<AdminHealth>({ method: 'GET', path: '/admin/health', ...admin() });
/** Presence checks and service probes; never a model request. */
export const runPreflight = () => request<PreflightResult>({ method: 'POST', path: '/admin/preflight', body: {}, ...admin() });
export const listWorkers = () => request<WorkerInfo[]>({ method: 'GET', path: '/admin/workers', ...admin() });
export const drainWorker = (id: string) => request<DrainResult>({ method: 'POST', path: `/admin/workers/${enc(id)}/drain`, body: {}, ...admin() });
