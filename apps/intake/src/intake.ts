import { voice } from '@livekit/agents';
import type { PackBody } from '@desk/packs';
import type { ToolRegistry } from '@desk/tools';
import type { IntakeContext, Lang, Phase } from './tools.ts';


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
  private readonly base: string;
  private readonly waiting: string;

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
      /** The call's pack: the instructions and the waiting addendum come from it. */
      pack: PackBody;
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
    const { instructions, waiting } = deps.pack.intake;
    super({ instructions: instructions + preamble + (phase === 'waiting' ? waiting : ''), tools: registry.forPhase(phase, context) });
    self.agent = this;
    this.preamble = preamble;
    this.base = instructions;
    this.waiting = waiting;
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
    await this.updateInstructions(this.base + this.preamble + (phase === 'waiting' ? this.waiting : ''));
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
