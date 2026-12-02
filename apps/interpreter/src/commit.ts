/**
 * When to commit a sentence that did not end in . ? or ! : after a quiet spell. The spell starts when
 * a finished piece of transcript arrives, and starts again whenever a partial transcript shows the
 * speaker is still talking. Without that, "500 miligramos, | 2 veces al día." was split in two: the
 * next piece's final only arrives once it has been spoken and transcribed, well after 700 ms, while
 * its partials arrive as it is spoken.
 *
 * Partials alone came too late (call bcaa7004): the first partial of the next phrase arrives about when
 * the 700 ms runs out. So the wait also asks `busy()`, the sound itself (VoiceActivity): if the speaker
 * made speech-level sound in the last moment, they are mid-phrase, and the wait goes on.
 *
 * `maxHoldMs` bounds the wait from the first piece, so a line that never goes quiet (a TV behind the
 * caller, a long run-on sentence) is still committed and translated.
 */
export class SentenceTimer {
  private timer: NodeJS.Timeout | undefined;
  private since = 0;

  constructor(
    private readonly onQuiet: () => void,
    private readonly quietMs = 700,
    private readonly maxHoldMs = 4000,
    private readonly now: () => number = () => performance.now(),
    /** True while the speaker is audibly still talking (VoiceActivity.active). */
    private readonly busy: () => boolean = () => false,
    /** L2: the shorter spell for a piece that reads as a finished sentence (cascade.ts, readsComplete). */
    private readonly completeMs = quietMs,
    /** The longer spell for a piece ending on a negation, whose verb is probably coming (cascade.ts, endsNegated). */
    private readonly negatedMs = Math.max(quietMs, 1500),
  ) {
    this.spell = quietMs;
  }

  /** The quiet spell the current piece waits for: quietMs, or completeMs for a finished-looking one. */
  private spell: number;

  /**
   * A finished piece without end punctuation: wait for quiet. `hanging`: it ends on a connector
   * ("setenta y", "two point"), so the rest is surely coming: wait for it, up to the cap. `complete`:
   * it reads as a finished sentence, so a shorter quiet spell is enough. `negated`: it ends on "no", so
   * a longer spell (1.5 s), short of the cap.
   */
  piece(kind: 'hanging' | 'negated' | 'open' | 'complete' = 'open'): void {
    if (!this.timer) this.since = this.now();
    this.spell = kind === 'complete' ? Math.min(this.completeMs, this.quietMs) : kind === 'negated' ? this.negatedMs : this.quietMs;
    this.arm(kind === 'hanging');
  }

  /** A partial transcript: the speaker is still talking, so the quiet spell starts again, at full length. */
  speaking(): void {
    if (!this.timer) return;
    this.spell = this.quietMs;
    this.arm();
  }

  /** The sentence was committed (by punctuation, or by this timer): stop waiting. */
  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  get waiting(): boolean {
    return this.timer !== undefined;
  }

  private arm(hanging = false): void {
    clearTimeout(this.timer);
    const left = this.since + this.maxHoldMs - this.now();
    const wait = Math.max(0, hanging ? left : Math.min(this.spell, left));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // Still talking, and under the cap: look again shortly instead of cutting the sentence.
      if (this.busy() && this.now() - this.since < this.maxHoldMs) {
        this.timer = setTimeout(() => this.recheck(), RECHECK_MS);
        return;
      }
      this.onQuiet();
    }, wait);
  }

  private recheck(): void {
    this.timer = undefined;
    if (this.busy() && this.now() - this.since < this.maxHoldMs) this.timer = setTimeout(() => this.recheck(), RECHECK_MS);
    else this.onQuiet();
  }
}

const RECHECK_MS = 100;

/**
 * Is the speaker making speech-level sound right now? From the audio frames themselves, so it knows
 * at once, before any transcript. Line noise and the noise-filtered background sit far below the
 * threshold (the simulated line is about -60 dBFS; speech is -30 to -10).
 */
export class VoiceActivity {
  private lastVoice = -Infinity;

  constructor(
    /** RMS on a 16-bit scale; 330 is about -40 dBFS. */
    private readonly threshold = 330,
    /** How recent a loud frame must be to count as still talking. */
    private readonly withinMs = 250,
    private readonly now: () => number = () => performance.now(),
  ) {}

  hear(samples: Int16Array): void {
    if (!samples.length) return;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
    if (Math.sqrt(sum / samples.length) >= this.threshold) this.lastVoice = this.now();
  }

  active(): boolean {
    return this.now() - this.lastVoice <= this.withinMs;
  }
}
