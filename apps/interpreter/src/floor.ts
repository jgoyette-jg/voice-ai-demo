/**
 * In person (docs/in-person.md), both people and both translations share one tablet, so a translation
 * waits for the floor: it starts only when nobody is holding a button, and when the other lane's is not
 * playing. Without it, the first sentence of a long turn was played while its speaker was still talking,
 * at the tablet's ducked volume and into its open mic: the listener could miss it. A phone call has no
 * floor: each side has its own line.
 */
export class Floor<Side extends string = string> {
  private readonly talking = new Set<Side>();
  private playing = false;
  private readonly waiting: Array<() => void> = [];

  /** A button pressed. A translation already playing goes on (the tablet turns it down). */
  start(side: Side): void {
    this.talking.add(side);
  }
  /** A button let go. */
  end(side: Side): void {
    this.talking.delete(side);
    this.next();
  }

  /** Waits, first come first served, to play. Resolves with what gives the floor back; call it once done. */
  async take(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return () => {};
    if (this.talking.size === 0 && !this.playing && this.waiting.length === 0) this.playing = true;
    else {
      const got = await new Promise<boolean>((resolve) => {
        const go = () => {
          signal.removeEventListener('abort', quit);
          this.playing = true;
          resolve(true);
        };
        const quit = () => {
          this.waiting.splice(this.waiting.indexOf(go), 1);
          resolve(false);
        };
        this.waiting.push(go);
        signal.addEventListener('abort', quit, { once: true });
      });
      if (!got) return () => {};
    }
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.playing = false;
      this.next();
    };
  }

  private next(): void {
    if (this.talking.size === 0 && !this.playing) this.waiting.shift()?.();
  }
}
