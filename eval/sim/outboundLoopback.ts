/**
 * The real SIP path, on the only real number this project may dial: its own. The outbound intake rings
 * our Twilio number; our own inbound intake answers with its greeting; we see what the detector makes of
 * a bot. Both calls are hung up after 45 s whatever happens. Never prints the number.
 *   tsx --env-file=.env eval/sim/outboundLoopback.ts
 */
import { signInAs } from './session.ts';

const API = process.env.API_URL!;
// The desk's /api is per org (docs/decisions.md, 21): this runs as riverside-admin, the clinic org, as the desk sees it.
await signInAs('riverside-admin');
const own = process.env.PHONE_NUMBER;
if (!own) throw new Error('PHONE_NUMBER is not set');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const T = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
const get = async <V>(path: string) => (await fetch(`${API}${path}`)).json() as Promise<V>;
type Job = { id: string; status: string; outcome: string | null; callId: string | null; callState: string | null; endReason: string | null };
type Call = { id: string; direction: string; state: string; createdAt: string };

const before = new Set((await get<Call[]>('/api/calls')).map((c) => c.id));
// Our own number is in North Carolina; marked Hawaii so this self-call can run outside NC's calling hours.
const res = await fetch(`${API}/api/outbound`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ label: 'Loopback test', phone: own, language: 'es', usState: 'HI', consent: true, reason: 'appointment_reminder' }),
});
const { jobId } = (await res.json()) as { jobId: string };
console.log(`${T()} queued ${jobId.slice(0, 8)}`);
let last = '';
const end = Date.now() + 45_000;
while (Date.now() < end) {
  const job = (await get<Job[]>('/api/outbound')).find((j) => j.id === jobId);
  const calls = (await get<Call[]>('/api/calls')).filter((c) => !before.has(c.id));
  const line = `job ${job?.status}/${job?.outcome ?? '-'}; calls: ${calls.map((c) => `${c.direction} ${c.state}`).join(', ') || 'none open'}`;
  if (line !== last) console.log(`${T()} ${(last = line)}`);
  if (job && (job.callState === 'ended' || ['done', 'failed', 'blocked'].includes(job.status)) && calls.length === 0) break;
  await sleep(500);
}
for (const c of (await get<Call[]>('/api/calls')).filter((c) => !before.has(c.id))) {
  await fetch(`${API}/api/calls/${c.id}/hangup`, { method: 'POST' });
  console.log(`${T()} hung up the ${c.direction} call (${c.state})`);
}
const job = (await get<Job[]>('/api/outbound')).find((j) => j.id === jobId);
console.log(`${T()} final: job ${job?.status}/${job?.outcome}; outbound call ${job?.callState}/${job?.endReason}`);
