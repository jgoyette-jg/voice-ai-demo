/**
 * Push-to-talk on an in-person tablet (docs/in-person.md): one mic, two buttons. Which button is held
 * says who is speaking, and so which of the interpreter's two lanes hears the sound. Pure sequencing,
 * so it can be tested without audio: the tablet (tablet.ts) supplies what opening a side and ending a
 * turn do.
 *
 *   - One side at a time. The other button does nothing while one is held: a second speaker's words
 *     on the first one's lane would be translated into the wrong language.
 *   - A short tail after letting go, so the last syllable is not cut off. Pressing again within it goes
 *     on with the same turn.
 *   - A press on the other side during that tail closes the first side at once: the new speaker's first
 *     words must never reach the old speaker's lane.
 *   - Translations play quieter while a side is open (ducked): the tablet's own speaker in its mic is
 *     the echo that push-to-talk exists to keep out.
 */
export type Side = 'staff' | 'patient';

/** How long a side stays open after its button is let go. */
export const TALK_TAIL_MS = 200;

export interface GateIO {
  /** Sound from the mic reaches this side's track (true) or silence does (false). */
  open(side: Side, on: boolean): void;
  /** This side's turn begins: tell the interpreter, so no translation starts over the speaker. */
  turnStarted(side: Side): void;
  /** This side's turn is over: tell the interpreter, so it commits without waiting for quiet. */
  turnEnded(side: Side): void;
  /** Play translations quieter (true) or at full volume again (false). */
  duck(on: boolean): void;
}

export class TalkGate {
  private held: Side | null = null;
  private readonly closing = new Map<Side, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly io: GateIO,
    private readonly tailMs = TALK_TAIL_MS,
  ) {}

  /** The side whose button is held now, if any. */
  get holding(): Side | null {
    return this.held;
  }

  /** A side open now: held, or in its tail. */
  isOpen(side: Side): boolean {
    return this.held === side || this.closing.has(side);
  }

  /** Returns false when the press was ignored (the other side is held). */
  press(side: Side): boolean {
    if (this.held === side) return true;
    if (this.held !== null) return false;
    // Held before the other side closes, so closing it does not turn the translations back up.
    this.held = side;
    const tail = this.closing.get(side);
    if (tail !== undefined) {
      // Pressed again before the tail ran out: the same turn goes on.
      clearTimeout(tail);
      this.closing.delete(side);
    } else {
      const other: Side = side === 'staff' ? 'patient' : 'staff';
      if (this.closing.has(other)) this.close(other);
      this.io.open(side, true);
      this.io.turnStarted(side);
    }
    this.io.duck(true);
    return true;
  }

  release(side: Side): void {
    if (this.held !== side) return;
    this.held = null;
    this.closing.set(
      side,
      setTimeout(() => this.close(side), this.tailMs),
    );
  }

  /** Ends any open side now, its turn included (the session is ending). */
  dispose(): void {
    if (this.held) this.release(this.held);
    for (const side of [...this.closing.keys()]) this.close(side);
  }

  private close(side: Side): void {
    clearTimeout(this.closing.get(side));
    this.closing.delete(side);
    this.io.open(side, false);
    this.io.turnEnded(side);
    if (this.held === null && this.closing.size === 0) this.io.duck(false);
  }
}
