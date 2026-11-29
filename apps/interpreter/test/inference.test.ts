import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportRefusal, resetRefusalReports } from '../src/inference.ts';

describe('reporting model refusals to the desk', () => {
  const sent: unknown[] = [];
  beforeEach(() => {
    resetRefusalReports();
    sent.length = 0;
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => (sent.push(JSON.parse(init.body)), new Response('{}')));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reports a credits refusal, whatever shape the error event has', () => {
    expect(reportRefusal({ error: new Error('MaxGatewayCredits: credits exhausted') }, 1_000, 'http://api', 't')).toBe(true);
    expect(sent).toEqual([{ status: 'credits_exhausted', source: 'worker', detail: 'MaxGatewayCredits: credits exhausted' }]);
  });

  it("recognises each provider's way of saying the account is out of money", () => {
    for (const text of ['429 "LLM token credit quota exceeded, category: MaxGatewayCredits"', 'insufficient_quota: You exceeded your current quota', '429 RESOURCE_EXHAUSTED', 'HTTP 402 Payment Required', 'billing hard limit reached']) {
      resetRefusalReports();
      expect(reportRefusal(new Error(text), 1_000, 'http://api', 't')).toBe(true);
    }
  });

  it("Google's per-minute limit is a rate limit, though it is worded like an empty account", () => {
    const google429 = 'Google LLM: API error - 429 RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generate_content_paid_tier_input_token_count, limit: 16000. Generate content input tokens per minute limit exceeded on Tier 1. Please retry in 16.9s.';
    expect(reportRefusal(new Error(google429), 1_000, 'http://api', 't')).toBe(false);
    expect(reportRefusal(new Error('Rate limit reached for gpt-5.4-mini on tokens per min (TPM)'), 1_000, 'http://api', 't')).toBe(false);
    expect(reportRefusal(new Error('402 Your prepayment credits are depleted.'), 1_000, 'http://api', 't')).toBe(true);
  });

  it('a plain rate limit is not a credits refusal', () => {
    expect(reportRefusal(new Error('429 Too Many Requests'), 1_000, 'http://api', 't')).toBe(false);
  });

  it('ignores other errors', () => {
    expect(reportRefusal(new Error('socket hang up'), 1_000, 'http://api', 't')).toBe(false);
    expect(sent).toEqual([]);
  });

  it('reports at most once a minute per process', () => {
    reportRefusal(new Error('quota exceeded'), 1_000, 'http://api', 't');
    reportRefusal(new Error('quota exceeded'), 30_000, 'http://api', 't');
    reportRefusal(new Error('quota exceeded'), 62_000, 'http://api', 't');
    expect(sent).toHaveLength(2);
  });
});
