/**
 * Pure helpers for the Operations area (S17): readiness verdicts, the Inference state, worker load and
 * stage medians across recent calls. Counts, states and presence only: nothing here ever touches what
 * a caller or an operator said.
 */
import type { AdminHealth, CheckStatus, HealthCheck, PreflightResult, StageRow, WorkerInfo } from '../../lib/types.ts';

export { GRAFANA_DASHBOARD as GRAFANA_URL } from '../../lib/grafana.ts';
/** apps/api/src/shared.ts DRAIN_TTL_S: a drain stands for one hour, then lapses. */
export const DRAIN_HOURS = 1;
export const PRIVACY_NOTE = 'No conversation content is shown here.';
export const TELEMETRY_OFF = 'No metrics because telemetry is off: this is not zero traffic';

// ---- Check words: glyph + word + shape, color only reinforces ----

export const CHECK_WORDS: Record<CheckStatus, string> = {
  ok: 'OK',
  warn: 'Warning',
  block: 'Blocking',
  unchecked: 'Unknown',
};

export type CheckGroup = HealthCheck['group'];
export const GROUP_ORDER: CheckGroup[] = ['switches', 'safety', 'credentials', 'services', 'models'];
export const GROUP_TITLES: Record<CheckGroup, string> = {
  switches: 'Development switches',
  safety: 'Safety downgrades',
  credentials: 'Credentials (presence only)',
  services: 'Services',
  models: 'Inference',
};
export const GROUP_HELP: Record<CheckGroup, string> = {
  switches: 'Any switch that is on blocks real callers.',
  safety: 'These still work, with less protection for the caller.',
  credentials: 'Whether each one is set. Values are never read back.',
  services: 'What the API reaches right now.',
  models: 'The API never spends a model request on its own.',
};

export function groupChecks(checks: HealthCheck[]): Array<{ group: CheckGroup; checks: HealthCheck[] }> {
  const known = GROUP_ORDER.map((group) => ({ group, checks: checks.filter((c) => c.group === group) })).filter((g) => g.checks.length);
  return known;
}

export type Readiness = 'ready' | 'warnings' | 'blocking' | 'unknown';
export interface ReadinessSummary {
  verdict: Readiness;
  blocking: number;
  warnings: number;
  unknown: number;
  ok: number;
}

/**
 * Blocking wins, then warnings. 'Ready' needs every check answered: an unchecked inference probe on
 * its own does not turn the verdict unknown, but it is counted and shown hatched.
 */
export function summarize(preflight: PreflightResult | null): ReadinessSummary {
  const checks = preflight?.checks ?? [];
  const n = (s: CheckStatus) => checks.filter((c) => c.status === s).length;
  const blocking = n('block');
  const warnings = n('warn');
  const unknown = n('unchecked');
  const ok = n('ok');
  const verdict: Readiness = !preflight || checks.length === 0 ? 'unknown' : blocking ? 'blocking' : warnings ? 'warnings' : 'ready';
  return { verdict, blocking, warnings, unknown, ok };
}

export const READINESS_WORDS: Record<Readiness, string> = {
  ready: 'Ready for callers',
  warnings: 'Runs, with warnings',
  blocking: 'Not safe for real callers',
  unknown: 'Unknown',
};

// ---- Inference ----

export type InferenceState = 'exhausted' | 'refused' | 'ok' | 'unknown';
export interface InferenceView {
  state: InferenceState;
  /** The probe line: 'Last probe 10:42, "credit"'. Null when there was none. */
  lastProbeAt: string | null;
  lastResult: string | null;
  message: string | null;
  fix: string | null;
}

/** GET /admin/health `inference` (when the API sends it) wins over the preflight 'models' check. */
export function inferenceView(health: AdminHealth | null, preflight: PreflightResult | null): InferenceView {
  const i = health?.inference;
  const check = preflight?.checks.find((c) => c.group === 'models' && c.name === 'inference') ?? null;
  const base = { lastProbeAt: i?.lastProbeAt ?? null, lastResult: i?.lastResult ?? null, message: check?.message ?? null, fix: check?.fix ?? null };
  if (i?.status === 'credits_exhausted') return { ...base, state: 'exhausted' };
  if (i?.status === 'refused') return { ...base, state: 'refused' };
  if (check?.status === 'block') return { ...base, state: /credit/i.test(check.message) ? 'exhausted' : 'refused' };
  if (i?.status === 'ok' || check?.status === 'ok') return { ...base, state: 'ok' };
  return { ...base, state: 'unknown' };
}

// ---- Workers ----

export type WorkerState = 'draining' | 'accepting' | 'full' | 'unreported';
export function workerState(w: WorkerInfo): WorkerState {
  if (w.drainingSince) return 'draining';
  if (w.reportedAt === null) return 'unreported';
  const share = loadShare(w);
  if (share !== null && share >= 1) return 'full';
  return 'accepting';
}
export const WORKER_STATE_WORDS: Record<WorkerState, string> = {
  draining: 'Draining',
  accepting: 'Taking calls',
  full: 'Full',
  unreported: 'No capacity report',
};

/**
 * `load` is what the worker last reported to LiveKit (apps/interpreter/src/capacity.ts): a share from
 * 0 to 1, the larger of CPU and slots in use, and 1 while warming up or draining. A value above 1 is
 * read as a count of calls against `slots`.
 */
export function loadShare(w: Pick<WorkerInfo, 'load' | 'slots'>): number | null {
  if (w.load === null || !Number.isFinite(w.load)) return null;
  if (w.load <= 1) return Math.max(0, w.load);
  if (w.slots !== null && w.slots > 0) return Math.min(1, w.load / w.slots);
  return null;
}
export function loadWords(w: Pick<WorkerInfo, 'load' | 'slots'>): string {
  if (w.load === null) return 'Not reported';
  if (w.load > 1) return w.slots !== null ? `${w.load} of ${w.slots} slots` : `${w.load}`;
  const pct = Math.round(w.load * 100);
  return pct >= 100 ? '100% (full)' : `${pct}%`;
}

/** Interpreter workers still taking calls if `id` were drained. */
export function othersTakingCalls(workers: WorkerInfo[], id: string): WorkerInfo[] {
  const target = workers.find((w) => w.id === id);
  return workers.filter((w) => w.id !== id && !w.drainingSince && (!target || w.role === target.role));
}

// ---- Stage medians across calls ----

export const STAGE_ORDER = ['stt', 'commit', 'llm', 'tts', 'queue', 'total'] as const;
export const STAGE_WORDS: Record<string, { label: string; help: string }> = {
  stt: { label: 'Speech to text', help: 'End of speech to the final transcript' },
  commit: { label: 'Sentence complete', help: 'Final transcript to the decision that the sentence is complete' },
  llm: { label: 'Translation', help: "Commit to the translation's first token" },
  tts: { label: 'Voice', help: 'First token to the first translated audio' },
  queue: { label: 'Queue', help: 'Waiting behind earlier sentences before playing' },
  total: { label: 'Total', help: "End of speech to the listener's first translated audio" },
};

export function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] ?? 0;
  const b = sorted[hi] ?? a;
  return Math.round(a + (b - a) * (pos - lo));
}

export interface StageStat {
  stage: string;
  direction: string;
  n: number;
  median: number | null;
  p95: number | null;
}

/**
 * Medians over every recorded sentence (not a median of per-call medians), per direction and stage.
 * When rows carry no 'total', it is the sum of the stages of each sentence recorded together.
 */
export function aggregateStages(rows: StageRow[]): StageStat[] {
  const by = new Map<string, number[]>();
  const push = (direction: string, stage: string, ms: number) => {
    const k = `${direction}\u0000${stage}`;
    const list = by.get(k) ?? [];
    list.push(ms);
    by.set(k, list);
  };
  const hasTotal = rows.some((r) => r.stage === 'total');
  const sentences = new Map<string, { direction: string; sum: number }>();
  for (const r of rows) {
    if (!Number.isFinite(r.ms) || r.ms < 0) continue;
    push(String(r.direction), String(r.stage), r.ms);
    if (!hasTotal && r.stage !== 'total') {
      const k = `${r.direction}\u0000${r.recordedAt}`;
      const s = sentences.get(k) ?? { direction: String(r.direction), sum: 0 };
      s.sum += r.ms;
      sentences.set(k, s);
    }
  }
  if (!hasTotal) for (const s of sentences.values()) push(s.direction, 'total', s.sum);
  const out: StageStat[] = [];
  for (const [k, list] of by) {
    const [direction = '', stage = ''] = k.split('\u0000');
    const sorted = [...list].sort((a, b) => a - b);
    out.push({ direction, stage, n: sorted.length, median: quantile(sorted, 0.5), p95: quantile(sorted, 0.95) });
  }
  const rank = (s: string) => {
    const i = (STAGE_ORDER as readonly string[]).indexOf(s);
    return i < 0 ? 99 : i;
  };
  return out.sort((a, b) => rank(a.stage) - rank(b.stage) || a.direction.localeCompare(b.direction));
}

/** Runs `fn` over `items` with at most `limit` in flight. */
export async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
