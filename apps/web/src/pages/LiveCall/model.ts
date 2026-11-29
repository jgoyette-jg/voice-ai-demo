/**
 * Small helpers for the live call area that the shared lib does not have. All browser storage here is
 * sessionStorage, local to this tab, never sent: open-question ticks ('Your notes, not saved'),
 * read-back marks on already-heard flags, and the time of a rejoin after a reload.
 */
import { useCallback, useEffect, useState } from 'react';
import type { CallRoom } from '../../lib/callRoom.ts';
import { readJson, writeJson } from '../../lib/storage.ts';
import type { CallSummary } from '../../lib/types.ts';

/** The caller's language: the interpreter's detection first, then the AI's brief, then the outbound job. */
export function callerLanguageOf(call: CallSummary | undefined, room?: Pick<CallRoom, 'session'> | null): string | null {
  return room?.session?.callerLanguage ?? call?.brief?.language ?? call?.outbound?.language ?? null;
}

/** A DOM id for a caption pair, safe for querySelector. */
export const captionDomId = (key: string) => `caption-${key.replace(/[^\w-]/g, '-')}`;

export function scrollToCaption(key: string) {
  const el = document.getElementById(captionDomId(key));
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  el.classList.remove('is-pinged');
  void el.offsetWidth;
  el.classList.add('is-pinged');
  el.focus({ preventScroll: true });
}

/** Browser ms when `active` last became true, or null while it is false. */
export function useSince(active: boolean, key: unknown = null): number | null {
  const [since, setSince] = useState<number | null>(active ? Date.now() : null);
  useEffect(() => {
    setSince(active ? Date.now() : null);
  }, [active, key]);
  return active ? (since ?? Date.now()) : null;
}

// ---- Open-question ticks: 'Your notes, not saved' (read again by wrap-up) ----

const notesKey = (callId: string) => `desk.notes.v0.${callId}`;

export function readTicks(callId: string): Record<string, boolean> {
  return readJson<Record<string, boolean>>(notesKey(callId), {}, 'session');
}

export function useTicks(callId: string): [Record<string, boolean>, (question: string, on: boolean) => void] {
  const [ticks, setTicks] = useState(() => readTicks(callId));
  useEffect(() => setTicks(readTicks(callId)), [callId]);
  const set = useCallback(
    (question: string, on: boolean) =>
      setTicks((prev) => {
        const next = { ...prev, [question]: on };
        writeJson(notesKey(callId), next, 'session');
        return next;
      }),
    [callId],
  );
  return [ticks, set];
}

// ---- Read-back marks on already-heard flags (the room acknowledges held items only) ----

export type FlagAcks = Record<string, { how: 'read_back' | 'asked_repeat'; at: number }>;
const flagKey = (callId: string) => `desk.flagAck.v0.${callId}`;

export function readFlagAcks(callId: string): FlagAcks {
  return readJson<FlagAcks>(flagKey(callId), {}, 'session');
}

export function useFlagAcks(callId: string): [FlagAcks, (key: string, how: 'read_back' | 'asked_repeat') => void] {
  const [acks, setAcks] = useState(() => readFlagAcks(callId));
  useEffect(() => setAcks(readFlagAcks(callId)), [callId]);
  const ack = useCallback(
    (key: string, how: 'read_back' | 'asked_repeat') =>
      setAcks((prev) => {
        if (prev[key]) return prev;
        const next = { ...prev, [key]: { how, at: Date.now() } };
        writeJson(flagKey(callId), next, 'session');
        return next;
      }),
    [callId],
  );
  return [acks, ack];
}

// ---- A rejoin after a reload: captions from before it were not kept ----

const rejoinKey = (callId: string) => `desk.rejoinedAt.v0.${callId}`;

export const markRejoinedAfterReload = (callId: string) => writeJson(rejoinKey(callId), Date.now(), 'session');
export const rejoinedAfterReload = (callId: string): number | null => readJson<number | null>(rejoinKey(callId), null, 'session');

/** 'Marked read back' / 'Asked to repeat'. */
export const ackWords = (how: 'read_back' | 'asked_repeat') => (how === 'read_back' ? 'Marked read back' : 'Asked to repeat');

/** A short two-tone cue on the operator's own output (Settings: held-back cue). Never published. */
export function playHeldCue() {
  try {
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    gain.gain.value = 0.08;
    gain.connect(ctx.destination);
    [660, 440].forEach((f, i) => {
      const o = ctx.createOscillator();
      o.frequency.value = f;
      o.connect(gain);
      o.start(ctx.currentTime + i * 0.16);
      o.stop(ctx.currentTime + i * 0.16 + 0.14);
    });
    setTimeout(() => void ctx.close().catch(() => {}), 600);
  } catch {
    // No audio output available: the visual and screen-reader signals still fire.
  }
}
