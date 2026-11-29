import { allowedWebhookHosts, type ToolSpec } from '@desk/packs';
import { createHmac } from 'node:crypto';
import type { SecretLookup } from '@desk/interpreter/secrets.ts';

const MAX_RESPONSE_BYTES = 16 * 1024;

/** What a webhook receives. Its arguments come from the model, so they can carry what the caller said. */
export interface WebhookRequest {
  tool: string;
  arguments: unknown;
  call: { id: string; language: string; phase: string };
  pack: { id: string; version: number };
}

/**
 * Signs a request body: hex HMAC-SHA256 of `${timestamp}.${body}` with the pack's secret. A receiver
 * recomputes it and rejects a timestamp older than a few minutes, so a captured request cannot be replayed.
 */
export const sign = (secret: string, timestamp: string, body: string) => createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

/**
 * A tool a pack defines as an HTTPS endpoint. Publishing already checked the URL; every call checks it
 * again against this worker's own allowlist, because a pack is data and this is where it leaves the system.
 */
export function webhookExecute(spec: ToolSpec & { handler: { kind: 'webhook' } }, pack: { id: string; version: number }, secretOf: SecretLookup) {
  return async (args: unknown, ctx: { callId: string; language(): string; phase(): string }, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const url = new URL(spec.handler.url);
    if (!allowedWebhookHosts().has(url.hostname)) throw new Error(`${url.hostname} is not an allowed webhook host on this worker`);
    let secret: string;
    try {
      secret = await secretOf(spec.handler.secret, ctx.callId);
    } catch (err) {
      throw new Error(`this tool is not configured (${err instanceof Error ? err.message : 'its secret is unavailable'})`);
    }

    const body = JSON.stringify({
      tool: spec.name,
      arguments: args,
      call: { id: ctx.callId, language: ctx.language(), phase: ctx.phase() },
      pack,
    } satisfies WebhookRequest);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(spec.handler.auth === 'bearer'
          ? { authorization: `Bearer ${secret}` }
          : { 'x-desk-timestamp': timestamp, 'x-desk-signature': `sha256=${sign(secret, timestamp, body)}` }),
      },
      body,
      signal,
      redirect: 'error', // a redirect could leave the allowlist
    });
    if (!res.ok) throw new Error(`the service answered ${res.status}`);
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_RESPONSE_BYTES) throw new Error('the service answered with too much data');
    const text = await res.text();
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error('the service answered with too much data');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('the service did not answer with JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the service did not answer with a JSON object');
    return parsed as Record<string, unknown>;
  };
}
