import { languageName } from '@desk/domain';
import { type llm, voice } from '@livekit/agents';
import { languagesOf, type PackBody } from '@desk/packs';
import { afterTurn } from './language.ts';
import type { ToolRegistry } from '@desk/tools';
import type { IntakeContext, Lang, Phase } from './tools.ts';


/**
 * The intake conversation. Phases decide which tools the model is offered: once a person has been
 * asked for, request_person is gone, which keeps the prompt short and makes a second request impossible.
 *
 * On an outbound call, request_person refuses until the patient has spoken twice after the opening:
 * once to confirm who they are, then again after hearing why the clinic called. The clinic knowing why
 * it called is not the patient asking for anyone, and a prompt alone did not hold that: GPT-5.4 mini
 * handed off the moment a patient said "Sí, soy yo", with a reason she never gave (decisions.md, 16).
 * The tool stays offered and refuses with a reason, rather than being hidden: hidden, the model told
 * the patient "le paso con una enfermera" and hung up. The count comes from the conversation itself,
 * which a voice call and a text test fill the same way.
 *
 * The call's language is decided in code (language.ts), before each reply, from what speech-to-text
 * heard in the caller's turn (`heard`); the instructions name the language to reply in, so the words
 * and the voice always match. There is no tool for it.
 */
export class IntakeAgent extends voice.Agent {
  readonly context: IntakeContext;
  private language: Lang;
  private phaseNow: Phase;
  private round = 0;
  private ending = false;
  private handingOver = false;
  private readonly preamble: string;
  private readonly base: string;
  private readonly waiting: string;
  /** Outbound only: request_person refuses until the patient has spoken twice after this point. */
  private readonly outbound: boolean;
  private openingAt = 0;
  /** Whether the caller has been heard in the call's language yet (language.ts). */
  private languageConfirmed = false;
  /** What speech-to-text heard in the caller's current turn, with the language of each piece. */
  private turnHeard: Array<{ language: string | null; text: string }> = [];
  private readonly served: readonly Lang[];

  constructor(
    private readonly registry: ToolRegistry<IntakeContext>,
    deps: {
      callId: string;
      desk: IntakeContext['desk'];
      language?: Lang;
      /** The caller's language is known, not assumed (an outbound call): switching takes two words. */
      languageKnown?: boolean;
      phase?: Phase;
      /** Called when the language changes, to switch the voice. */
      onLanguage?: (language: Lang) => void;
      onEnd?: () => void;
      /** Extra instructions for this call, such as an outbound call's purpose. */
      preamble?: string;
      /** The call's pack: the instructions and the waiting addendum come from it. */
      pack: PackBody;
      /** We placed this call: request_person waits for the person called (see the class comment). */
      outbound?: boolean;
    },
  ) {
    const language = deps.language ?? languagesOf(deps.pack).callers[0]!;
    const phase = deps.phase ?? 'intake';
    const self: { agent?: IntakeAgent } = {};
    const context: IntakeContext = {
      callId: deps.callId,
      desk: deps.desk,
      language: () => self.agent!.language,
      languages: () => languagesOf(deps.pack).callers,
      setLanguage: (l) => {
        if (self.agent!.language === l) return;
        self.agent!.language = l;
        deps.onLanguage?.(l);
        void self.agent!.updateInstructions(self.agent!.instructionsNow());
      },
      phase: () => self.agent!.phaseNow,
      setPhase: (p) => void self.agent!.enter(p),
      offerRound: () => self.agent!.round,
      requestEnd: () => {
        self.agent!.ending = true;
        deps.onEnd?.();
      },
      leaving: () => self.agent!.handingOver,
      handoffRefusal: () => self.agent!.handoffRefusal(),
    };
    const preamble = deps.preamble ?? '';
    const { instructions, waiting } = deps.pack.intake;
    super({ instructions: instructions + preamble + (phase === 'waiting' ? waiting : '') + replyIn(language), tools: registry.forPhase(phase, context) });
    self.agent = this;
    this.preamble = preamble;
    this.base = instructions;
    this.waiting = waiting;
    this.context = context;
    this.language = language;
    this.phaseNow = phase;
    this.outbound = !!deps.outbound;
    this.served = languagesOf(deps.pack).callers;
    // A call that starts in a known language (we dialed the patient in it) is confirmed from the start.
    this.languageConfirmed = deps.languageKnown ?? false;
  }

  /** A final transcript of the caller, with the language speech-to-text heard it in. */
  heard(language: string | null, text: string): void {
    this.turnHeard.push({ language, text });
  }

  /** Before each reply: switch the call's language if the caller's turn was in another one. */
  override async onUserTurnCompleted(_chatCtx: llm.ChatContext, _message: llm.ChatMessage): Promise<void> {
    const next = afterTurn({ language: this.language, confirmed: this.languageConfirmed }, this.turnHeard, this.served);
    this.turnHeard = [];
    this.languageConfirmed = next.confirmed;
    if (next.language === this.language) return;
    this.context.setLanguage(next.language); // the voice
    await this.updateInstructions(this.instructionsNow()); // before this reply is generated
  }

  private instructionsNow(): string {
    return this.base + this.preamble + (this.phaseNow === 'waiting' ? this.waiting : '') + replyIn(this.language);
  }

  /** The scripted opening was said: only what the patient says from here counts. */
  openingSaid(): void {
    this.openingAt = this.chatCtx.items.length;
  }

  /** Why request_person may not run yet, or undefined when it may. */
  handoffRefusal(): string | undefined {
    if (!this.outbound) return undefined;
    const spoke = this.chatCtx.items.slice(this.openingAt).filter((i) => i.type === 'message' && i.role === 'user').length;
    if (spoke >= 2) return undefined;
    // Generic on purpose: what only a person may handle (a dose, a payment...) is the pack's outbound
    // preamble, which the model already has; this names no domain.
    return 'Not yet: you placed this call, so knowing why is not a reason to hand off. Tell them why you are calling and let them answer. Do not say anyone is coming and do not end the call. If they then ask for someone, or raise something your instructions say you cannot handle, call request_person with what they said.';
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
    await this.updateInstructions(this.instructionsNow());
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

/** The language to reply in, set by the call (language.ts), so the words match the voice. */
const replyIn = (language: Lang) => `
The caller is being answered in ${languageName(language)}: reply in ${languageName(language)}.`;
