/**
 * Tells the desk when a model refuses for credits or quota, so the operator screen can say calls
 * cannot be interpreted instead of claiming the caller hears them. Observes only: it never retries,
 * never changes what the model does, and reports at most once a minute per process.
 */
/**
 * How each provider says "no money left": LiveKit Inference ("credit quota exceeded"), OpenAI
 * ("insufficient_quota"), Google (a 402, "prepayment credits are depleted"), and a plain 402 Payment
 * Required from the others.
 *
 * A rate limit is not this, even when worded the same way: Google answers a per-minute limit with
 * RESOURCE_EXHAUSTED, "exceeded your current quota" and "check your plan and billing details", exactly
 * like an empty account. A rate limit clears in seconds and the fallback adapter rides it out; showing
 * "out of credits" on the call screen for it would be a false alarm. So anything naming a per-minute
 * limit or a retry delay is a rate limit first.
 */
const MONEY = /credit|quota|resource_exhausted|payment required|\b402\b|billing|depleted/i;
const RATE_LIMIT = /per minute|per min\b|\btpm\b|\brpm\b|rate.?limit|retry in|tokens per|requests per/i;
export const isCreditsRefusal = (text: string): boolean => MONEY.test(text) && !RATE_LIMIT.test(text);
const EVERY_MS = 60_000;
let lastSent = Number.NEGATIVE_INFINITY;

const message = (err: unknown): string => {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'error' in err) return message((err as { error: unknown }).error);
  return String(err);
};

/** True when the error is a credits or quota refusal (and was reported, or recently was). */
export function reportRefusal(err: unknown, now = Date.now(), base = process.env.API_URL, token = process.env.INTERNAL_TOKEN): boolean {
  const text = message(err);
  if (!isCreditsRefusal(text)) return false;
  if (!base || !token || now - lastSent < EVERY_MS) return true;
  lastSent = now;
  void fetch(`${base}/internal/inference`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': token },
    body: JSON.stringify({ status: 'credits_exhausted', source: 'worker', detail: text.slice(0, 120) }),
    signal: AbortSignal.timeout(2000),
  }).catch(() => {});
  return true;
}

/** Watch a model (STT, LLM, TTS): their 'error' events carry the provider's refusal. */
export function watchModel<T extends { on(event: 'error', listener: (e: never) => void): unknown }>(model: T): T {
  model.on('error', ((e: unknown) => void reportRefusal(e)) as (e: never) => void);
  return model;
}

/** Tests only. */
export const resetRefusalReports = () => void (lastSent = Number.NEGATIVE_INFINITY);
