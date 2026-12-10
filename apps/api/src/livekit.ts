import { JobRestartPolicy, type ParticipantInfo, ParticipantInfo_Kind } from '@livekit/protocol';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { OPERATOR_IDENTITY, type RoomSeen } from './reconcile.ts';

export const OPERATOR = OPERATOR_IDENTITY;

/** A participant publishing in a call room, by what LiveKit says it is (reconcile.ts, strangers). */
export interface PublisherSeen {
  identity: string;
  kind: 'sip' | 'agent' | 'other';
}

/**
 * SIM_DIAL=1 (development only): the harness that "answers" a simulated outbound call joins as
 * 'callee' with an ordinary token, standing in for the phone leg.
 */
function kindOf(p: ParticipantInfo): PublisherSeen['kind'] {
  if (p.kind === ParticipantInfo_Kind.SIP) return 'sip';
  if (p.kind === ParticipantInfo_Kind.AGENT) return 'agent';
  if (process.env.SIM_DIAL === '1' && p.identity === 'callee') return 'sip';
  return 'other';
}
export const INTERPRETER = 'interpreter';

/** Everything the API asks of LiveKit. A fake stands in for it in tests. */
/** An interpreter in a call room, by the attempt it says it is. */
export interface InterpreterSeen {
  identity: string;
  attempt: number;
}

export interface LiveKit {
  url: string;
  /** Sends a new interpreter into the call room. Never restarted by LiveKit: the reconciler decides. */
  /** `inPerson`: listen to the tablet's two mics (staff-mic, patient-mic) instead of a phone leg. */
  dispatchInterpreter(room: string, meta: { callId: string; attempt: number; language?: string; standby?: boolean; pack?: { id: string; version: number }; inPerson?: boolean }): Promise<void>;
  /** `tablet`: an in-person tablet, which also sends the interpreter its turn ends as data. */
  operatorToken(room: string, operatorId: string, opts?: { tablet?: boolean }): Promise<string>;
  /** `undefined` when LiveKit could not be asked. */
  observe(
    room: string,
  ): Promise<{ exists: boolean; callerPresent: boolean; operatorPresent: boolean; interpreters: InterpreterSeen[]; publishers?: PublisherSeen[] } | undefined>;
  /** Removes a participant server side: works on a hung process that no longer reads replies. */
  removeParticipant(room: string, identity: string): Promise<void>;
  deleteRoom(room: string): Promise<void>;
  /** Call rooms that exist now; `undefined` when LiveKit could not be asked. */
  callRooms(): Promise<RoomSeen[] | undefined>;
  /** With a call id, the intake resumes that call instead of registering a new one. */
  dispatchIntake(
    room: string,
    /** `state`: a replacement's call state, so it resumes in the right phase ('offered': waiting for a person). */
    meta?: { callId: string; outbound?: boolean; language?: string; pack?: { id: string; version: number }; state?: string },
  ): Promise<void>;
}

export function liveKit(url: string, key: string, secret: string): LiveKit {
  const http = url.replace(/^ws/, 'http');
  const rooms = new RoomServiceClient(http, key, secret);
  const dispatch = new AgentDispatchClient(http, key, secret);
  return {
    url,
    async dispatchInterpreter(room, meta) {
      await dispatch.createDispatch(room, INTERPRETER, {
        metadata: JSON.stringify(meta),
        restartPolicy: JobRestartPolicy.JRP_NEVER,
      });
    },
    async operatorToken(room, operatorId, opts) {
      const token = new AccessToken(key, secret, { identity: OPERATOR, name: operatorId, ttl: '2h' });
      // The operator's browser restricts its own mic to the interpreter before publishing. A tablet
      // also tells the interpreter when a push-to-talk turn ends (docs/in-person.md); a desk sends no data.
      token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: opts?.tablet === true });
      return token.toJwt();
    },
    async observe(room) {
      try {
        const [listed] = await rooms.listRooms([room]);
        if (!listed) return { exists: false, callerPresent: false, operatorPresent: false, interpreters: [] };
        const people = await rooms.listParticipants(room);
        return {
          exists: true,
          callerPresent: people.some((p) => p.kind === ParticipantInfo_Kind.SIP),
          operatorPresent: people.some((p) => p.identity === OPERATOR),
          interpreters: people
            .filter((p) => p.attributes?.role === 'interpreter')
            .map((p) => ({ identity: p.identity, attempt: Number(p.attributes.attempt ?? 0) })),
          publishers: people.filter((p) => p.tracks.length > 0).map((p) => ({ identity: p.identity, kind: kindOf(p) })),
        };
      } catch {
        return undefined;
      }
    },
    async removeParticipant(room, identity) {
      await rooms.removeParticipant(room, identity);
    },
    async deleteRoom(room) {
      await rooms.deleteRoom(room).catch(() => {});
    },
    async callRooms() {
      try {
        const calls = (await rooms.listRooms()).filter((r) => r.name.startsWith('call-'));
        return await Promise.all(
          calls.map(async (r) => {
            const people = await rooms.listParticipants(r.name);
            return {
              name: r.name,
              createdAt: Number(r.creationTimeMs) || Number(r.creationTime) * 1000,
              hasCaller: people.some((p) => p.kind === ParticipantInfo_Kind.SIP),
              hasAgent: people.some((p) => p.kind === ParticipantInfo_Kind.AGENT),
            };
          }),
        );
      } catch {
        return undefined;
      }
    },
    async dispatchIntake(room, meta) {
      await dispatch.createDispatch(room, 'intake', { restartPolicy: JobRestartPolicy.JRP_NEVER, ...(meta ? { metadata: JSON.stringify(meta) } : {}) });
    },
  };
}
