/**
 * Drains an interpreter worker: its calls hand over to another worker, and it takes no new ones.
 * What SIGTERM does on Linux (apps/interpreter/src/capacity.ts); on Windows a SIGTERM from another
 * process kills outright, so this asks the API directly.
 *   tsx --env-file=.env scripts/drain.ts <workerId>
 *   tsx --env-file=.env scripts/drain.ts --call <callId>    (the worker running that call's interpreter)
 */
const API = process.env.API_URL!;
const headers = { 'content-type': 'application/json', 'x-internal-token': process.env.INTERNAL_TOKEN! };
let [first, second] = process.argv.slice(2);
if (first === '--call') {
  const r = (await (await fetch(`${API}/internal/calls/${second}/interpreter`, { headers })).json()) as { workerId?: string; attempt?: number };
  if (!r.workerId) throw new Error('no live interpreter is reporting for that call');
  console.log(`call ${second?.slice(0, 8)}: interpreter ${r.attempt} runs on worker ${r.workerId}`);
  first = r.workerId;
}
if (!first) throw new Error('usage: drain.ts <workerId> | --call <callId>');
const res = await fetch(`${API}/internal/workers/${encodeURIComponent(first)}/drain`, { method: 'POST', headers, body: '{}' });
console.log(res.ok ? `worker ${first}: draining` : `failed: ${res.status} ${await res.text()}`);
