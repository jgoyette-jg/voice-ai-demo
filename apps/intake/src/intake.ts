import { voice } from '@livekit/agents';
import type { ToolRegistry } from '@desk/tools';
import type { IntakeContext, Lang, Phase } from './tools.ts';

export const BRIDGING: Record<Lang, string> = {
  en: "I've found someone for you. Connecting you now.",
  es: 'Ya encontré a alguien. Le comunico ahora.',
};

const INSTRUCTIONS = `You answer the phone for Riverside Clinic, a demonstration clinic.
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
- Clinic hours are 8 am to 5 pm, Monday to Friday.`;

const WAITING = `\nA staff member has already been asked to take this call; do not try to ask again.
Keep the caller company briefly and reassure them. Do not ask more intake questions, but when they
volunteer details, pass them on with add_details. If they would rather get a callback, arrange it.`;

/**
 * The intake conversation. Phases decide which tools the model is offered: once a person has been
 * asked for, request_person is gone, which keeps the prompt short and makes a second request impossible.
 */
export class IntakeAgent extends voice.Agent {
  readonly context: IntakeContext;
  private language: Lang;
  private phaseNow: Phase;
  private round = 0;
  private ending = false;
  private handingOver = false;
  private readonly preamble: string;

  constructor(
    private readonly registry: ToolRegistry<IntakeContext>,
    deps: {
      callId: string;
      desk: IntakeContext['desk'];
      language?: Lang;
      phase?: Phase;
      /** Called when the language changes, to switch the voice. */
      onLanguage?: (language: Lang) => void;
      onEnd?: () => void;
      /** Extra instructions for this call, such as an outbound call's purpose. */
      preamble?: string;
    },
  ) {
    const language = deps.language ?? 'en';
    const phase = deps.phase ?? 'intake';
    const self: { agent?: IntakeAgent } = {};
    const context: IntakeContext = {
      callId: deps.callId,
      desk: deps.desk,
      language: () => self.agent!.language,
      setLanguage: (l) => {
        self.agent!.language = l;
        deps.onLanguage?.(l);
      },
      phase: () => self.agent!.phaseNow,
      setPhase: (p) => void self.agent!.enter(p),
      offerRound: () => self.agent!.round,
      requestEnd: () => {
        self.agent!.ending = true;
        deps.onEnd?.();
      },
      leaving: () => self.agent!.handingOver,
    };
    const preamble = deps.preamble ?? '';
    super({ instructions: INSTRUCTIONS + preamble + (phase === 'waiting' ? WAITING : ''), tools: registry.forPhase(phase, context) });
    self.agent = this;
    this.preamble = preamble;
    this.context = context;
    this.language = language;
    this.phaseNow = phase;
  }

  get currentLanguage(): Lang {
    return this.language;
  }
  get currentPhase(): Phase {
    return this.phaseNow;
  }
  get endRequested(): boolean {
    return this.ending;
  }

  /** Swaps the tools and instructions for a phase. */
  async enter(phase: Phase): Promise<void> {
    this.phaseNow = phase;
    await this.updateTools(this.registry.forPhase(phase, this.context));
    await this.updateInstructions(INSTRUCTIONS + this.preamble + (phase === 'waiting' ? WAITING : ''));
  }

  /** Nobody took the call in time: back to intake, with a new offer round. */
  async offerExpired(): Promise<void> {
    this.round++;
    await this.enter('intake');
  }

  /** From here on no tool may act; the call belongs to the person. */
  beginHandover(): void {
    this.handingOver = true;
  }
}
