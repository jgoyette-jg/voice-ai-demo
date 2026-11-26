/**
 * A caller without a phone: joins a new call room as a SIP-kind participant, sends a 300 Hz "voice",
 * and asks for the intake the way the dispatch rule does for real calls. Stays until killed or the
 * room is deleted.
 *   tsx --env-file=.env spikes/fakeCaller.ts [seconds=300]
 */
import { Room, RoomEvent } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient } from 'livekit-server-sdk';
import { speak } from './ear.ts';

const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const seconds = Number(process.argv[2] ?? 300);
const room = `call-fake-${Date.now().toString(36)}`;
const token = new AccessToken(key, secret, { identity: 'sip_fake', ttl: seconds + 60 });
token.kind = 'sip';
token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });

const r = new Room();
const stop = new AbortController();
await r.connect(url, await token.toJwt(), { autoSubscribe: true, dynacast: false });
await speak(r, 300, stop.signal);
await new AgentDispatchClient(url.replace(/^ws/, 'http'), key, secret).createDispatch(room, 'intake');
console.log(`calling from ${room} for up to ${seconds}s`);
await Promise.race([new Promise((res) => r.once(RoomEvent.Disconnected, res)), new Promise((res) => setTimeout(res, seconds * 1000))]);
stop.abort();
await r.disconnect();
console.log('hung up');
await new Promise((res) => setTimeout(res, 800));
process.exit(0);
