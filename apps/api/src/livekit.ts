import { JobRestartPolicy, ParticipantInfo_Kind } from '@livekit/protocol';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import type { RoomSeen } from './reconcile.ts';

export const OPERATOR = 'operator';
export const INTERPRETER = 'interpreter';

/** Everything the API asks of LiveKit. A fake stands in for it in tests. */
export interface LiveKit {
  url: string;
  /** Sends a new interpreter into the call room. Never restarted by LiveKit: the reconciler decides. */
  dispatchInterpreter(room: string, meta: { callId: string; attempt: number; language?: string }): Promise<void>;
  operatorToken(room: string, operatorId: string): Promise<string>;
  /** `undefined` when LiveKit could not be asked. */
  observe(room: string): Promise<{ exists: boolean; callerPresent: boolean; operatorPresent: boolean } | undefined>;
  deleteRoom(room: string): Promise<void>;
  /** Call rooms that exist now; `undefined` when LiveKit could not be asked. */
  callRooms(): Promise<RoomSeen[] | undefined>;
  /** With a call id, the intake resumes that call instead of registering a new one. */
  dispatchIntake(room: string, meta?: { callId: string; outbound?: boolean; language?: string }): Promise<void>;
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
    async operatorToken(room, operatorId) {
      const token = new AccessToken(key, secret, { identity: OPERATOR, name: operatorId, ttl: '2h' });
      // The operator's browser restricts its own mic to the interpreter before publishing.
      token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: false });
      return token.toJwt();
    },
    async observe(room) {
      try {
        const [listed] = await rooms.listRooms([room]);
        if (!listed) return { exists: false, callerPresent: false, operatorPresent: false };
        const people = await rooms.listParticipants(room);
        return {
          exists: true,
          callerPresent: people.some((p) => p.kind === ParticipantInfo_Kind.SIP),
          operatorPresent: people.some((p) => p.identity === OPERATOR),
        };
      } catch {
        return undefined;
      }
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
