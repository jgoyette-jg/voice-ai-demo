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
