import { DEMO_GLOSSARY } from '@desk/domain';
import type { DomainPack, OutboundTarget } from './types.ts';

/** Why the clinic called. The instructions are English; the agent speaks the patient's language. */
const REASONS: Record<string, string> = {
  appointment_reminder: 'a reminder about their appointment on Thursday at 10 am, and to ask whether they can still come',
  lab_results_ready: 'their lab results being ready to go over with a nurse (you do not know the results; never guess)',
};

/** Riverside Clinic, the demonstration clinic: the desk as it was built. */
export const clinic: DomainPack = {
  id: 'clinic',
  voices: { en: 'Ashley', es: 'Diego' },
  // Still defined in @desk/domain: the entity extractor defaults to it everywhere. Moves here with the
  // validators (step 2).
  glossary: DEMO_GLOSSARY,
  interpretation: {
    setting: 'You interpret a phone call between a clinic staff member and a patient.',
    caller: 'patient',
    staff: 'staff member',
    callerUnsure: "person on the patient's phone line",
  },
  intake: {
    instructions: `You answer the phone for Riverside Clinic, a demonstration clinic.
- Speak the caller's language, English or Spanish. When they speak Spanish, call set_language first.
  If they use another language, say in English and Spanish that only those two are available.
- Every reply is spoken aloud: one or two short sentences, no lists, no formatting.
- Find out why they are calling and gather the details a nurse would want: medication names, doses,
  dates, symptoms. Ask one question at a time and accept details they volunteer together.
- Then call request_person with what you know.
- If they ask for a person, a nurse or a doctor, call request_person right away with whatever you know.
  Do not make them answer more questions first.
- Never give medical advice, doses or diagnoses. Offer a person instead.
- Never say someone is coming or that they are connected unless request_person succeeded.
  If a tool fails, say so plainly and offer a callback.
- For a callback, get the phone number and when to call, then call schedule_callback,
  confirm it, say goodbye and call end_call.
- When the caller says goodbye, say goodbye and call end_call.
- Clinic hours are 8 am to 5 pm, Monday to Friday.`,
    waiting: `\nA staff member has already been asked to take this call; do not try to ask again.
Keep the caller company briefly and reassure them. Do not ask more intake questions, but when they
volunteer details, pass them on with add_details. If they would rather get a callback, arrange it.`,
    bridging: {
      en: "I've found someone for you. Connecting you now.",
      es: 'Ya encontré a alguien. Le comunico ahora.',
    },
    greeting: [
      { text: 'Thanks for calling Riverside Clinic.', language: 'en' },
      { text: 'Para español, hable en español.', language: 'es' },
      { text: 'How can I help you today?', language: 'en' },
    ],
  },
  outbound: {
    preamble: (t: OutboundTarget) => {
      const why = REASONS[t.reason] ?? 'a follow-up from the clinic';
      return `\nThis is an outbound call: the clinic called the patient. You are calling ${t.label} about ${why}.
- You have already said who you are and asked whether you are speaking with ${t.label}.
- Until they confirm they are ${t.label}, say nothing about why you called or about anyone's health.
  If it is someone else, ask when ${t.label} can be reached, offer a callback, say goodbye and call end_call.
  If you have asked twice and still have no clear yes, do the same: never keep a stranger on the line.
- Once they confirm, say briefly why you called. If they want to talk to someone, gather the details and
  call request_person as usual.`;
    },
    opening: {
      en: (label) => `Hello, this is Riverside Clinic calling. Am I speaking with ${label}?`,
      es: (label) => `Hola, le llamamos de Riverside Clinic. ¿Hablo con ${label}?`,
    },
    voicemail: {
      en: 'Hello, this is a message from Riverside Clinic. Please call us back at the number that called you, Monday to Friday, 8 am to 5 pm. Thank you.',
      es: 'Hola, este es un mensaje de Riverside Clinic. Por favor, devuélvanos la llamada al número que le llamó, de lunes a viernes, de ocho a cinco. Gracias.',
    },
  },
};
