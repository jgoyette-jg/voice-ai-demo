/**
 * What each half of the tablet says, in that person's own language. Keyed by every language the desk
 * supports, so adding one to @desk/domain fails the build here until its words are written.
 */
import type { Lang } from '@desk/domain';

export interface HalfStrings {
  /** The language's own name, for the patient to find theirs. */
  endonym: string;
  holdToSpeak: string;
  speaking: string;
  otherSpeaking: string;
  starting: string;
  /** The patient's half, when the staff member's sentence is held for a check. */
  checking: string;
  /** The patient's half, while the staff member's sentence is held: no translation of it is played. */
  heldForYou: string;
  you: string;
  them: string;
}

export const STRINGS: Record<Lang, HalfStrings> = {
  en: {
    endonym: 'English',
    holdToSpeak: 'Hold to speak',
    speaking: 'Listening. Let go when you finish.',
    otherSpeaking: 'Wait: the other person is speaking',
    starting: 'Starting the interpreter…',
    checking: 'One moment: a detail is being checked.',
    heldForYou: 'Not said yet: being checked.',
    you: 'You',
    them: 'Them',
  },
  es: {
    endonym: 'Español',
    holdToSpeak: 'Mantenga pulsado para hablar',
    speaking: 'Escuchando. Suelte al terminar.',
    otherSpeaking: 'Espere: la otra persona está hablando',
    starting: 'Iniciando el intérprete…',
    checking: 'Un momento: se está comprobando un detalle.',
    heldForYou: 'Aún no dicho: se está comprobando.',
    you: 'Usted',
    them: 'Personal',
  },
};
