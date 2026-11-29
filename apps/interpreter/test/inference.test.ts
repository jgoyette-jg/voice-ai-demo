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
