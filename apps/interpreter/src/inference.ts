/**
 * Tells the desk when a model refuses for credits or quota, so the operator screen can say calls
 * cannot be interpreted instead of claiming the caller hears them. Observes only: it never retries,
 * never changes what the model does, and reports at most once a minute per process.
 */
/**
 * How each provider says "no money left": LiveKit Inference ("credit quota exceeded"), OpenAI
 * ("insufficient_quota"), Google ("RESOURCE_EXHAUSTED"), and a plain 402 Payment Required from the
 * others. A 429 alone is a rate limit, not this: the fallback adapter rides those out.
 */
const REFUSAL = /credit|quota|resource_exhausted|payment required|\b402\b|billing/i;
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
  if (!REFUSAL.test(text)) return false;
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
