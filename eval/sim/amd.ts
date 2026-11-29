/**
 * Answering-machine detection, measured: how long a person waits after "¿Bueno?" before the agent
 * speaks, and whether machines are told apart. Each trial is a real outbound job to a fictional
 * 212-555-01xx number, answered by this harness (SIM_DIAL), through the running desk.
 *   tsx --env-file=.env eval/sim/amd.ts [repeats=2]
 * Needs `pnpm dev` with SIM_DIAL=1. No real number is ever dialed. Results: eval/results/amd-*.json.
 */
import { initializeLogger } from '@livekit/agents';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Callee, line } from './callee.ts';

initializeLogger({ pretty: false, level: 'error' });
const API = process.env.API_URL!;
const creds = { url: process.env.LIVEKIT_URL!, key: process.env.LIVEKIT_API_KEY!, secret: process.env.LIVEKIT_API_SECRET! };
const repeats = Number(process.argv[2] ?? 2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Job = { id: string; status: string; outcome: string | null; room: string | null; callState: string | null };
const job = async (id: string) => ((await (await fetch(`${API}/api/outbound`)).json()) as Job[]).find((j) => j.id === id);
async function until<V>(get: () => Promise<V | undefined>, ms: number): Promise<V | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await get();
    if (v !== undefined) return v;
    await sleep(200);
  }
  return undefined;
}

// People answering: the short greetings a detector must call human at once, Spanish first.
const PEOPLE = ['¿Bueno?', '¿Diga?', '¿Aló?', '¿Sí?', 'Hello?', 'Hola, buenas tardes.', 'Sí, ¿quién habla?', 'Bueno, ¿quién es?'];
// Machines, with the verdict expected.
const MACHINES: Array<{ text: string; expect: string; beep: boolean }> = [
  { text: 'Hola, ha llamado al buzón de voz de María López. En este momento no puedo atender su llamada. Por favor, deje su mensaje después del tono.', expect: 'voicemail', beep: true },
  { text: 'El buzón de voz del número que usted marcó está lleno y no puede recibir mensajes. Adiós.', expect: 'unavailable', beep: false },
  { text: 'Gracias por llamar a Farmacia Central. Para español, oprima dos. Para inglés, oprima uno.', expect: 'ivr', beep: false },
];

let number = 110; // 212-555-0110 and up: reserved for fiction, answered by this harness
async function trial(text: string, beep: boolean) {
  const phone = `+1212555${String(number++).padStart(4, '0')}`;
  const res = await fetch(`${API}/api/outbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'María López', phone, language: 'es', usState: 'HI', consent: true, reason: 'appointment_reminder' }),
  });
  const { jobId } = (await res.json()) as { jobId: string };
  const audio = await line(text);
  const room = await until(async () => (await job(jobId))?.room ?? undefined, 20_000);
  if (!room) return { text, jobId, error: 'never dialed' };
  const callee = new Callee(creds);
  await callee.join(room, audio.rate);
  await sleep(1500); // rings
  await callee.answer();
  await sleep(600);
  const ended = await callee.say(text);
  if (beep) await callee.beep();
  // A person hears the agent; a machine's verdict lands on the job.
  await until(async () => (callee.firstAgentAudio ? true : undefined), 20_000);
  const outcome = await until(async () => ((await job(jobId))?.outcome ?? undefined) || undefined, 25_000);
  const waitedMs = callee.firstAgentAudio ? callee.firstAgentAudio - ended : null;
  await callee.hangUp();
  await until(async () => ((await job(jobId))?.callState === 'ended' ? true : undefined), 20_000);
  return { text, jobId: jobId.slice(0, 8), outcome, waitedMs };
}

const results: Array<Record<string, unknown>> = [];
for (let r = 0; r < repeats; r++) {
  for (const text of PEOPLE) {
    const t = await trial(text, false);
    results.push({ kind: 'person', ...t });
    console.log(`person   ${String(t.outcome).padEnd(11)} ${t.waitedMs === null ? '  no greeting' : `${String(t.waitedMs).padStart(6)} ms`}  "${text}"  ${t.jobId}`);
  }
}
for (const m of MACHINES) {
  const t = await trial(m.text, m.beep);
  results.push({ kind: 'machine', expect: m.expect, ...t });
  console.log(`machine  ${String(t.outcome).padEnd(11)} expected ${m.expect.padEnd(11)} ${t.outcome === m.expect ? 'ok' : 'WRONG'}  "${m.text.slice(0, 50)}…"  ${t.jobId}`);
}

const people = results.filter((r) => r.kind === 'person');
const waits = people.map((r) => r.waitedMs as number | null).filter((w): w is number => w !== null).sort((a, b) => a - b);
const pct = (p: number) => (waits.length ? waits[Math.min(waits.length - 1, Math.floor(p * waits.length))] : null);
const summary = {
  people: people.length,
  calledHuman: people.filter((r) => r.outcome === 'human').length,
  calledUncertain: people.filter((r) => r.outcome === 'uncertain').length,
  calledMachine: people.filter((r) => r.outcome !== 'human' && r.outcome !== 'uncertain').length,
  waitMedianMs: pct(0.5),
  waitP90Ms: pct(0.9),
  waitMaxMs: waits.at(-1) ?? null,
  machinesRight: results.filter((r) => r.kind === 'machine' && r.outcome === r.expect).length,
  machines: MACHINES.length,
};
console.log('\n', summary);
mkdirSync('eval/results', { recursive: true });
const file = `eval/results/amd-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
writeFileSync(file, JSON.stringify({ models: process.env.MODELS ?? 'inference', summary, results }, null, 2));
console.log(`saved ${file}`);
process.exit(0);
