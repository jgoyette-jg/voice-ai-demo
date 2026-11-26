/**
 * Reproduces a lost subscription: the operator fully reconnects (republishing its mic), then the
 * interpreter resumes 1.3 or 3 s later. Without a fix the interpreter stays deaf to the operator,
 * with or without track permissions. `fix` runs bridge.ts's keepSubscribed.
 *   tsx --env-file=.env spikes/lostSubscription.ts [fix]
 */
import { Room, RoomEvent, SimulateScenarioKind, TrackKind } from '@livekit/rtc-node';
import { AccessToken } from 'livekit-server-sdk';
import { Audience } from '../apps/interpreter/src/audience.ts';
import { Ear, speak } from './ear.ts';
import { keepSubscribed } from '../apps/interpreter/src/bridge.ts';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function trial(gapMs: number, perms: boolean) {
  const name = `deaf-${Date.now().toString(36)}`, stop = new AbortController();
  const join = async (identity: string) => {
    const t = new AccessToken(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, { identity, ttl: 300 }); t.addGrant({ roomJoin: true, room: name });
    const r = new Room(); await r.connect(process.env.LIVEKIT_URL!, await t.toJwt(), { autoSubscribe: true, dynacast: false }); return r;
  };
  const interp = await join('interpreter'), op = await join('operator');
  const a = perms ? Audience.lock(op) : null; a?.allow(['interpreter']);
  const ear = new Ear(interp, [1000]);
  const fix = process.argv[2] === 'fix' ? keepSubscribed(interp, 'operator') : () => {};
  await speak(op, 1000, stop.signal); await sleep(2500);
  void op.simulateScenario(SimulateScenarioKind.SIMULATE_FULL_RECONNECT);
  await sleep(gapMs);
  void interp.simulateScenario(SimulateScenarioKind.SIMULATE_SIGNAL_RECONNECT);
  await sleep(7000); ear.reset(); await sleep(2000);
  const pub = [...(interp.remoteParticipants.get('operator')?.trackPublications.values() ?? [])].find((p) => p.kind === TrackKind.KIND_AUDIO);
  const heard = ear.get(1000);
  console.log(`gap ${String(gapMs).padStart(4)} ms  perms=${perms ? 'on ' : 'off'}  ${heard > 1500 ? 'hears operator' : 'DEAF          '} level=${heard}  publication subscribed=${pub?.subscribed}`);
  fix(); stop.abort(); a?.close(); await op.disconnect(); await interp.disconnect();
}
for (const gap of [1300, 3000]) for (const perms of [true, false]) await trial(gap, perms);
await sleep(800); process.exit(0);
