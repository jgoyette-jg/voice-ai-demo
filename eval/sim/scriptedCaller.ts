/**
 * A scripted Spanish caller for testing the desk by hand, as if a real patient rang in. No phone needed.
 *
 *   pnpm sim:caller                 the built-in appointment script
 *   pnpm sim:caller my-script.json  your own: { "intake": ["..."], "receptionist": ["..."] }
 *
 * It joins a call room as the phone line does (line noise between lines, like a real SIP leg) and the AI
 * intake answers. It says the `intake` lines one per AI turn, then waits quietly. The call shows up in
 * the queue for you to claim in the UI. Once the interpreter has joined, every time you finish
 * speaking (your translation has played and the line has gone quiet) it says the next `receptionist`
 * line. After the last line it waits for your goodbye, then hangs up. Hang up from the desk at any time;
 * Ctrl+C hangs up too.
 *
 * Needs `pnpm dev` running. It uses the same speech and voice providers as the agents.
 */
import { readFileSync } from 'node:fs';
import { initializeLogger } from '@livekit/agents';
import { ParticipantKind, RoomEvent } from '@livekit/rtc-node';
import { AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { Callee, line as voiceLine, usingFallbackVoice } from './callee.ts';

interface Script {
  intake: string[];
  receptionist: string[];
}

/** A patient booking a diabetes check-up (the conversation in docs: receptionist in English). */
const APPOINTMENT: Script = {
  intake: [
    'Hola, buenas tardes. Quisiera hacer una cita con el doctor, por favor.',
    'Es para un control de la diabetes. Tomo metformina, quinientos miligramos, dos veces al día.',
    'Prefiero el próximo martes por la mañana, si es posible.',
    '¿Me puede comunicar con alguien de la recepción, por favor?',
  ],
  receptionist: [
    'Hola, buenas tardes. Quisiera hacer una cita con el doctor, por favor.',
    'Es para un control de la diabetes. Tomo metformina, quinientos miligramos, dos veces al día.',
    'Me llamo Carlos López. Nací el doce de marzo de mil novecientos setenta y ocho.',
    'Prefiero el próximo martes por la mañana, si es posible.',
    'Sí, el martes a las diez está perfecto.',
    'De acuerdo. ¿Tengo que estar en ayunas para los análisis?',
    'Entendido. Muchas gracias, adiós.',
  ],
};

/** The other side has finished a turn: it spoke after `since`, and has been quiet this long. */
const QUIET_MS = 1800;

initializeLogger({ pretty: false, level: 'error' });
const file = process.argv[2];
const script: Script = file ? (JSON.parse(readFileSync(file, 'utf8')) as Script) : APPOINTMENT;
const url = process.env.LIVEKIT_URL!;
const key = process.env.LIVEKIT_API_KEY!;
const secret = process.env.LIVEKIT_API_SECRET!;
const http = url.replace(/^ws/, 'http');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (s: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${s}`);

const roomName = `call-sim-${Date.now().toString(36)}`;
const caller = new Callee({ url, key, secret }, log);
const rooms = new RoomServiceClient(http, key, secret);
let over = false;

const agents = () => [...caller.room.remoteParticipants.values()].filter((p) => p.kind === ParticipantKind.AGENT);
const intakeHere = () => agents().some((p) => p.attributes.role === 'intake');
const interpreterHere = () => agents().some((p) => p.attributes.role === 'interpreter');

/** Waits until the other side has spoken since `since` and then gone quiet; false if the call ended or `stop()`. */
async function turnAfter(since: number, what: string, stop: () => boolean = () => false): Promise<boolean> {
  let said = false;
  while (!over && !stop()) {
    const spoke = caller.agentSpeechStarts.some((t) => t > since);
    if (spoke && Date.now() - caller.lastAgentAudio > QUIET_MS) return true;
    if (!said && Date.now() - since > 8000) {
      log(`(waiting for ${what})`);
      said = true;
    }
    await sleep(100);
  }
  return false;
}

async function hangUp(why: string, code = 0) {
  if (over) return;
  over = true;
  log(`hanging up: ${why}`);
  await caller.hangUp().catch(() => {});
  await sleep(500);
  process.exit(code);
}
process.on('SIGINT', () => void hangUp('stopped (Ctrl+C)'));

try {
  // Every line is voiced before dialing: the caller then answers without a pause to synthesize.
  log(`preparing ${script.intake.length + script.receptionist.length} lines`);
  // One at a time: the voice account allows 5 concurrent syntheses, shared with the running agents.
  let voiced: Array<Awaited<ReturnType<typeof voiceLine>>> = [];
  for (const t of [...script.intake, ...script.receptionist]) voiced.push(await voiceLine(t));
  // Inworld failed part-way: voice every line again with the fallback, so the call has one voice.
  if (usingFallbackVoice() && voiced.some((v) => v.rate !== voiced.at(-1)!.rate)) {
    voiced = [];
    for (const t of [...script.intake, ...script.receptionist]) voiced.push(await voiceLine(t));
  }
  // Answered as a real inbound SIP leg is: joined, active, microphone open.
  await caller.join(roomName, voiced[0]!.rate);
  await caller.answer();
  caller.room.on(RoomEvent.Disconnected, () => void hangUp('the call ended'));
  await new AgentDispatchClient(http, key, secret).createDispatch(roomName, 'intake');
  log(`calling the clinic from ${roomName}`);

  // When a person claimed the call: the moment the interpreter joined. Watched all along, so an
  // early claim (the intake's "connecting you now" line, then the interpreter) is never mistaken for
  // an intake turn, and the receptionist's first words are never mistaken for the intake's.
  let handoffAt = 0;
  const watch = setInterval(() => {
    if (!handoffAt && interpreterHere()) handoffAt = Date.now();
  }, 100);
  const claimed = () => handoffAt > 0 || interpreterHere();

  // The AI intake: one line per AI turn (the greeting is its first turn).
  let since = Date.now();
  for (const line of script.intake) {
    if (!(await turnAfter(since, 'the AI intake', claimed)) || claimed()) break;
    // That turn may have been the intake's goodbye ("Le comunico ahora"): give the handoff a moment.
    await sleep(1500);
    if (claimed() || !intakeHere()) break;
    since = await caller.say(line);
  }

  if (!claimed()) log('>>> waiting for you to claim the call in the desk (Queue)');
  while (!over && !claimed()) await sleep(100);
  clearInterval(watch);
  handoffAt ||= Date.now();
  log('>>> interpreter joined: go ahead and speak as the receptionist');

  // The intake may still be saying "Le comunico ahora" as the interpreter joins: count from when it left.
  const leaveBy = Date.now() + 10_000;
  while (!over && intakeHere() && Date.now() < leaveBy) await sleep(100);
  const intakeGoneAt = Date.now();

  // The receptionist: each time you finish a turn, the next line (counted from the handoff).
  since = Math.max(handoffAt, intakeGoneAt - 100);
  for (const line of script.receptionist) {
    if (!(await turnAfter(since, 'the receptionist'))) break;
    since = await caller.say(line);
  }
  log('script done: waiting for your goodbye');
  const end = Date.now() + 30_000;
  while (!over && Date.now() < end && !(caller.agentSpeechStarts.some((t) => t > since) && Date.now() - caller.lastAgentAudio > QUIET_MS)) await sleep(200);
  await hangUp('end of the script');
} catch (err) {
  console.error(err);
  await rooms.deleteRoom(roomName).catch(() => {});
  await hangUp('error', 1);
}
