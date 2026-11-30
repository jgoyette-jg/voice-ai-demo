/** A pack's own brief fields: offered to the model as request_person's `details`, labelled in the brief. */
import { BUILT_IN, type BriefField } from '@desk/packs';
import { describe, expect, it } from 'vitest';
import { toolFromSpec } from '../src/tools.ts';

const FIELDS: BriefField[] = [
  { key: 'policyNumber', label: 'Policy number', description: 'The policy number as the caller read it out.', required: true },
  { key: 'incidentDate', label: 'Date of the incident', description: 'When the damage or accident happened.', required: false },
];
const spec = BUILT_IN.clinic!.tools.find((t) => t.name === 'request_person')!;
const noSecrets = async () => undefined as never;

function run(args: Record<string, unknown>, fields = FIELDS) {
  const events: Array<Record<string, unknown>> = [];
  const ctx = {
    callId: 'call-1',
    desk: { event: async (_id: string, _eventId: string, body: Record<string, unknown>) => (events.push(body), { status: 'applied' }), toolCall: async () => {} },
    language: () => 'es' as const,
    setLanguage: () => {},
    phase: () => 'intake' as const,
    setPhase: () => {},
    offerRound: () => 1,
    requestEnd: () => {},
    leaving: () => false,
  };
  const tool = toolFromSpec(spec, { id: 'claims', version: 1 }, noSecrets, fields);
  return { tool, done: () => tool.execute(args as never, ctx as never, new AbortController().signal).then(() => events[0]?.brief) };
}

describe("the pack's brief fields", () => {
  it('are offered to the model with their descriptions', () => {
    const { tool } = run({});
    const details = (tool.parameters.shape as Record<string, { unwrap(): { shape: Record<string, { description?: string }> } }>).details!;
    expect(details.unwrap().shape.policyNumber!.description).toBe('The policy number as the caller read it out.');
  });

  it('reach the brief labelled, and a required one never given becomes an open question', async () => {
    const brief = await run({ reason: 'Hail damage to the roof', facts: [], openQuestions: [], details: { incidentDate: 'last Tuesday', unknown: 'x' } }).done();
    expect(brief).toMatchObject({
      details: [{ label: 'Date of the incident', value: 'last Tuesday' }],
      openQuestions: ['Policy number: not given yet'],
    });
  });

  it('a pack without fields gives the tool exactly the schema it wrote', () => {
    const { tool } = run({}, []);
    expect(Object.keys(tool.parameters.shape)).not.toContain('details');
  });
});
