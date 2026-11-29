import { normalize } from '@desk/domain';
import { voice } from '@livekit/agents';
import { type Room, RoomEvent } from '@livekit/rtc-node';
import { SipClient, TwirpError } from 'livekit-server-sdk';
import { makeAmdLLM, modelSource } from '@desk/interpreter/models.ts';
import { AMD_PROMPT } from './amdPrompt.ts';
import type { Lang } from './tools.ts';

/** The callee's identity in the room: known before they exist, so the session and AMD can bind to it. */
export const CALLEE = 'callee';

/** What the API hands the one intake allowed to dial. */
export interface DialTarget {
  jobId: string;
  phone: string;
  language: Lang;
  label: string;
  reason: string;
}

export type DialOutcome = 'human' | 'uncertain' | 'voicemail' | 'ivr' | 'unavailable' | 'no_answer' | 'busy' | 'failed' | 'refused';


/** Numbers this worker will ever dial: checked here as well as in the API's gate. */
function allowed(phone: string): boolean {
  const list = [...(process.env.DIAL_ALLOWLIST ?? '').split(','), process.env.PHONE_NUMBER ?? ''].map((s) => s.trim()).filter(Boolean).map(normalize);
  return list.includes(normalize(phone)) || simulated(phone);
}

/**
 * Development only: fictional 555-01xx numbers are "answered" by a simulation harness joining the room
 * as the callee, instead of ringing a phone. Off unless SIM_DIAL=1.
 */
function simulated(phone: string): boolean {
  return process.env.SIM_DIAL === '1' && /^\+1\d{3}55501\d\d$/.test(normalize(phone));
}

/** A SIP failure, read as an outcome. */
function sipOutcome(err: unknown): DialOutcome | undefined {
  if (err instanceof Error && err.name === 'TimeoutError') return 'no_answer';
  if (!(err instanceof TwirpError)) return undefined;
  const code = Number(err.metadata?.sip_status_code);
  if (!code) return undefined;
  if ([486, 600, 603].includes(code)) return 'busy';
  if ([408, 480, 487].includes(code)) return 'no_answer';
  return 'failed';
}

/**
 * Dials and classifies who answered. The detector starts before the dial so no audio is missed, and
 * while it listens the session's own replies are paused (the SDK does this), so the agent never answers
 * a voicemail greeting.
 */
export async function dialAndDetect(
  room: Room,
  session: voice.AgentSession,
  target: DialTarget,
  ringSeconds = 30,
): Promise<{ outcome: DialOutcome; detail: string }> {
  if (!allowed(target.phone)) return { outcome: 'refused', detail: 'not on this worker’s dial allowlist' };

  const detector = new voice.AMD(session, {
    participantIdentity: CALLEE,
    stt: null, // reuse the session's speech-to-text: one fewer connection per call
    // A classifier LiveKit benchmarked for this, with the provider keys (models.ts), never the call's own
    // chain: with GPT-5.4 mini a quarter of people waited ~19 s. Left unset in direct mode, the detector
    // would pick an Inference model whenever LiveKit credentials exist, which is always.
    llm: makeAmdLLM() ?? (modelSource() === 'direct' ? null : undefined),
    // Spanish greetings: "¿Diga?" was "uncertain" with the SDK's English-only examples.
    prompt: AMD_PROMPT,
    noSpeechTimeoutMs: 6000, // phone callees often answer and wait; shorter than the default
  });
  const verdict = detector.execute();
  verdict.catch(() => {}); // settled below; never an unhandled rejection
  try {
    if (simulated(target.phone)) {
      const answered = await answeredWithin(room, CALLEE, ringSeconds * 1000);
      if (!answered) return { outcome: 'no_answer', detail: 'simulated: nobody joined' };
    } else {
      const sip = new SipClient(process.env.LIVEKIT_URL!, process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET);
      try {
        await sip.createSipParticipant(process.env.SIP_OUTBOUND_TRUNK_ID!, target.phone, room.name!, {
          participantIdentity: CALLEE,
          participantName: 'Callee',
          hidePhoneNumber: true, // the operator's browser sees participant attributes
          ringingTimeout: ringSeconds,
          // A hard stop at the carrier side: two bots answering each other cannot talk forever.
          maxCallDuration: 20 * 60,
          waitUntilAnswered: true,
          timeout: ringSeconds + 15,
        });
      } catch (err) {
        const outcome = sipOutcome(err);
        if (!outcome) throw err; // a wrong trunk or credentials: a bug, not a call outcome
        return { outcome, detail: err instanceof TwirpError ? `SIP ${String(err.metadata?.sip_status_code)}` : 'ring timeout' };
      }
      // The call can end just before waitUntilAnswered returns.
      if (!room.remoteParticipants.has(CALLEE)) return { outcome: 'no_answer', detail: 'gone before answering' };
    }

    const v = await verdict;
    const outcome: DialOutcome =
      v.category === voice.AMDCategory.HUMAN
        ? 'human'
        : v.category === voice.AMDCategory.MACHINE_VM
          ? 'voicemail'
          : v.category === voice.AMDCategory.MACHINE_IVR
            ? 'ivr'
            : v.category === voice.AMDCategory.MACHINE_UNAVAILABLE
              ? 'unavailable'
              : 'uncertain';
    return { outcome, detail: `${v.category}: ${v.reason} (${v.speechDurationMs} ms of speech, decided ${v.delayMs} ms after it)` };
  } finally {
    await detector.aclose().catch(() => {});
  }
}

/** Simulated waitUntilAnswered: the callee's SIP call status turns active, as a real SIP leg's does. */
function answeredWithin(room: Room, identity: string, ms: number): Promise<boolean> {
  const active = () => room.remoteParticipants.get(identity)?.attributes['sip.callStatus'] === 'active';
  if (active()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const check = () => active() && done(true);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantAttributesChanged, check).off(RoomEvent.ParticipantConnected, check);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), ms);
    room.on(RoomEvent.ParticipantAttributesChanged, check).on(RoomEvent.ParticipantConnected, check);
  });
}
