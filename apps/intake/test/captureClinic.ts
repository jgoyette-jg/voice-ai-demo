/**
 * Renders every clinic-specific string the agents produce, through whatever code is current. Run once
 * before moving the clinic into a pack (writes the fixture); the pack test renders them again and
 * must match byte for byte.
 *   tsx apps/intake/test/captureClinic.ts > apps/intake/test/fixtures/clinic-strings.json
 */
import { BUILT_IN, keyterms, renderOpening, renderPreamble } from '@desk/packs';
import { llm } from '@livekit/agents';
import { translationContext } from '../../interpreter/src/translate.ts';
import { greetingText } from '../src/greeting.ts';
import { IntakeAgent } from '../src/intake.ts';
import { intakeRegistry } from '../src/tools.ts';

const pack = BUILT_IN.clinic!;

export function renderClinic() {
  const desk = { event: async () => undefined, toolCall: async () => {} } as never;
  const target = { jobId: 'job', phone: '+12125550101', language: 'es' as const, label: 'María López', reason: 'appointment_reminder' };
  const agent = (o: Record<string, unknown>) => new IntakeAgent(intakeRegistry(pack), { callId: 'c', desk, pack, ...o }).instructions;
  const prompt = (r: Parameters<typeof translationContext>[0]) =>
    translationContext(r).items.map((m) => ('content' in m ? (m.content as unknown[]).join('') : '')).join('\n---\n');
  return {
    instructions: agent({}),
    instructionsWaiting: agent({ phase: 'waiting' }),
    instructionsOutbound: agent({ preamble: renderPreamble(pack, target) }),
    preambleUnknownReason: renderPreamble(pack, { ...target, reason: 'something_else' }),
    bridging: pack.intake.bridging,
    greeting: greetingText(pack),
    opening: { en: renderOpening(pack, 'en', 'Ana Ruiz'), es: renderOpening(pack, 'es', 'Ana Ruiz') },
    voicemail: pack.outbound.voicemail,
    translateCaller: prompt({ text: 'Tomo metformina.', from: 'es', to: 'en', speaker: 'patient', recent: 'caller: hola' }),
    translateStaff: prompt({ text: 'Take it with food.', from: 'en', to: 'es', speaker: 'staff member' }),
    keyterms: keyterms(pack),
    // What the model is shown for each phase's tools, in both of the SDK's JSON Schema modes.
    tools: Object.fromEntries(
      (['intake', 'waiting'] as const).map((phase) => [
        phase,
        intakeRegistry(pack)
          .forPhase(phase, {} as never)
          .map((t) => ({ name: (t as { name?: string }).name, description: t.description, openai: llm.toJsonSchema(t.parameters, true), plain: llm.toJsonSchema(t.parameters, false) })),
      ]),
    ),
  };
}

if (process.argv[1]?.endsWith('captureClinic.ts')) console.log(JSON.stringify(renderClinic(), null, 2));
