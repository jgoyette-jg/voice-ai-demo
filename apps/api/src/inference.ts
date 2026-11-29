/**
 * Whether models are answering, as last reported. The API never spends a model request to find out:
 * workers report a refusal that names credits or quota as it happens, and `pnpm preflight` reports
 * what its one probe saw. The report expires, so a stale "used up" clears itself; a worker that keeps
 * being refused keeps it fresh.
 */
import { z } from 'zod';
import type { Redis } from './shared.ts';

export const InferenceReport = z.object({
  status: z.enum(['ok', 'credits_exhausted']),
  source: z.enum(['worker', 'preflight']),
  /** The provider's words, cut short. Model errors carry no secrets, but nothing long is kept. */
  detail: z.string().max(500).nullish(),
});
export type InferenceReport = z.infer<typeof InferenceReport>;

export interface InferenceState {
  status: 'credits_exhausted';
  source: 'worker' | 'preflight';
  at: string;
  detail: string | null;
}

export interface InferenceStatus {
  get(): Promise<InferenceState | null>;
  /** 'ok' clears a standing report; 'credits_exhausted' sets or refreshes it. */
  report(r: InferenceReport, now?: number): Promise<void>;
}

const KEY = 'desk:inference';
export const INFERENCE_TTL_MS = 30 * 60_000;

const state = (r: InferenceReport, now: number): InferenceState => ({
  status: 'credits_exhausted',
  source: r.source,
  at: new Date(now).toISOString(),
  detail: r.detail ? r.detail.slice(0, 120) : null,
});

export function redisInference(redis: Redis, ttlMs = INFERENCE_TTL_MS): InferenceStatus {
  return {
    async get() {
      const raw = await redis.get(KEY);
      return raw ? (JSON.parse(raw) as InferenceState) : null;
    },
    async report(r, now = Date.now()) {
      if (r.status === 'ok') await redis.del(KEY);
      else await redis.set(KEY, JSON.stringify(state(r, now)), { PX: ttlMs });
    },
  };
}

/** For tests and a desk without Redis. */
export function memoryInference(ttlMs = INFERENCE_TTL_MS, clock = () => Date.now()): InferenceStatus {
  let held: { s: InferenceState; until: number } | null = null;
  return {
    async get() {
      if (held && clock() >= held.until) held = null;
      return held?.s ?? null;
    },
    async report(r, now = clock()) {
      held = r.status === 'ok' ? null : { s: state(r, now), until: now + ttlMs };
    },
  };
}
