/**
 * Renders every clinic-specific string the agents produce, through whatever code is current. Run once
 * before moving the clinic into a pack (writes the fixture); the pack test renders them again and
 * must match byte for byte.
 *   tsx apps/intake/test/captureClinic.ts > apps/intake/test/fixtures/clinic-strings.json
 */
import { DEMO_GLOSSARY } from '@desk/domain';
import { translationContext } from '../../interpreter/src/translate.ts';
import { GREETING_TEXT } from '../src/greeting.ts';
import { BRIDGING, IntakeAgent } from '../src/intake.ts';
import { OPENING, preamble, VOICEMAIL } from '../src/outbound.ts';
import { intakeRegistry } from '../src/tools.ts';

export function renderClinic() {
  const desk = { event: async () => undefined, toolCall: async () => {} } as never;
  const target = { jobId: 'job', phone: '+12125550101', language: 'es' as const, label: 'María López', reason: 'appointment_reminder' };
  const agent = (o: Record<string, unknown>) => new IntakeAgent(intakeRegistry(), { callId: 'c', desk, ...o }).instructions;
  const prompt = (r: Parameters<typeof translationContext>[0]) =>
    translationContext(r).items.map((m) => ('content' in m ? (m.content as unknown[]).join('') : '')).join('\n---\n');
  return {
    instructions: agent({}),
    instructionsWaiting: agent({ phase: 'waiting' }),
    instructionsOutbound: agent({ preamble: preamble(target) }),
    preambleUnknownReason: preamble({ ...target, reason: 'something_else' }),
    bridging: BRIDGING,
    greeting: GREETING_TEXT,
    opening: { en: OPENING.en('Ana Ruiz'), es: OPENING.es('Ana Ruiz') },
    voicemail: VOICEMAIL,
    translateCaller: prompt({ text: 'Tomo metformina.', from: 'es', to: 'en', speaker: 'patient', recent: 'caller: hola' }),
    translateStaff: prompt({ text: 'Take it with food.', from: 'en', to: 'es', speaker: 'staff member' }),
    keyterms: [...new Set(Object.values(DEMO_GLOSSARY).flat())],
  };
}

if (process.argv[1]?.endsWith('captureClinic.ts')) console.log(JSON.stringify(renderClinic(), null, 2));
