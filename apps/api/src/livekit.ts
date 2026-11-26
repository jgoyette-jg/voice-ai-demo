import { JobRestartPolicy, ParticipantInfo_Kind } from '@livekit/protocol';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';

export const OPERATOR = 'operator';
export const INTERPRETER = 'interpreter';

/** Everything the API asks of LiveKit. A fake stands in for it in tests. */
export interface LiveKit {
  url: string;
  /** Sends a new interpreter into the call room. Never restarted by LiveKit: the reconciler decides. */
  dispatchInterpreter(room: string, meta: { callId: string; attempt: number }): Promise<void>;
  operatorToken(room: string, operatorId: string): Promise<string>;
  /** `undefined` when LiveKit could not be asked. */
  observe(room: string): Promise<{ exists: boolean; callerPresent: boolean; operatorPresent: boolean } | undefined>;
  deleteRoom(room: string): Promise<void>;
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
  };
}
