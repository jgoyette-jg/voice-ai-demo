/**
 * When to commit a sentence that did not end in . ? or ! : after a quiet spell. The spell starts when
 * a finished piece of transcript arrives, and starts again whenever a partial transcript shows the
 * speaker is still talking. Without that, "500 miligramos, | 2 veces al día." was split in two: the
 * next piece's final only arrives once it has been spoken and transcribed, well after 700 ms, while
 * its partials arrive as it is spoken.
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
  ) {}

  /** A finished piece without end punctuation: wait for quiet. */
  piece(): void {
    if (!this.timer) this.since = this.now();
    this.arm();
  }

  /** A partial transcript: the speaker is still talking, so the quiet spell starts again. */
  speaking(): void {
    if (this.timer) this.arm();
  }

  /** The sentence was committed (by punctuation, or by this timer): stop waiting. */
  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  get waiting(): boolean {
    return this.timer !== undefined;
  }

  private arm(): void {
    clearTimeout(this.timer);
    const left = this.since + this.maxHoldMs - this.now();
    const wait = Math.max(0, Math.min(this.quietMs, left));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.onQuiet();
    }, wait);
  }
}
