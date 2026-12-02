/**
 * L1 (docs/prd.md), measured: how long a sentence without end punctuation takes from its final
 * transcript to the first translated audio, with drafts on and off, through the real cascade, the real
 * translation model and the real voice. Speech-to-text is replaced by final transcripts sent at once,
 * so the only difference between the two runs is whether translation starts during the commit wait.
 *
 *   tsx --env-file=.env eval/interp/drafts.ts [rounds=3] [modes=off,on]
 *
 * Modes: `off` (no drafts, 700 ms wait), `on` (drafts, 700 ms), `l2` (drafts, and 300 ms for a sentence
 * that reads as finished: cascade.ts, readsComplete). `on,l2` measures L2 on top of L1.
 *
 * The simulated call (`pnpm eval:call`) rarely meets this case: the recognizer punctuates clean
 * synthesized speech, so almost every sentence commits at once. Real callers trail off more.
 */
import { initializeLogger, stt as sttTypes } from '@livekit/agents';
import { BUILT_IN, inLang } from '@desk/packs';
import { Conversation, cascade, KeptVoices, type StageTimes } from '../../apps/interpreter/src/cascade.ts';
import { makeLLM, makeTTS } from '../../apps/interpreter/src/models.ts';
import type { Lang } from '@desk/domain';

initializeLogger({ pretty: false, level: 'error' });
const ROUNDS = Number(process.argv[2] ?? 3);
const pack = BUILT_IN.clinic!;
const llm = makeLLM();
// One voice per language for the run, as the interpreter keeps one per call (L3).
const tts = new KeptVoices((l: Lang) => makeTTS({ language: l, voice: inLang(pack, pack.voices, l) }).tts).get;

// Without end punctuation, as a recognizer gives a sentence the speaker trailed off on.
const SENTENCES: Array<{ from: Lang; to: Lang; text: string }> = [
  { from: 'en', to: 'es', text: 'The doctor can see you on Thursday morning' },
  { from: 'en', to: 'es', text: 'Please bring your insurance card and a list of your medications' },
  { from: 'en', to: 'es', text: 'Take 500 milligrams twice a day with food' }, // guarded: a number
  { from: 'es', to: 'en', text: 'Me duele la cabeza desde ayer en la tarde' },
  { from: 'es', to: 'en', text: 'No sé si tengo que dejar de tomar la pastilla' },
  { from: 'es', to: 'en', text: 'Tomo metformina de 850 miligramos' }, // guarded
];

/** One sentence, one cascade: final transcript in, time to the first translated audio out. */
type Mode = 'off' | 'on' | 'l2';
const MODES = (process.argv[3] ?? 'off,on').split(',') as Mode[];

async function once(s: (typeof SENTENCES)[number], mode: Mode): Promise<{ ms: number; stages: StageTimes }> {
  const drafts = mode !== 'off';
  const abort = new AbortController();
  let push: ((e: unknown) => void) | undefined;
  const queued: unknown[] = [];
  const stt = {
    async close() {},
    stream: () => ({
      pushFrame() {},
      endInput() {},
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const e = queued.shift();
          if (e) yield e;
          else await new Promise<void>((r) => (push = () => r()));
        }
      },
    }),
  };
  let stages: StageTimes | undefined;
  const run = cascade(
    { stt: () => stt as never, llm, tts, conversation: new Conversation(s.from === 'es' ? 'es' : 'es'), onCaption: () => {}, onStages: (t) => (stages = t), pack, drafts, ...(mode === 'l2' ? { commitCompleteMs: 300 } : {}) },
    { speaker: s.from === 'en' ? 'operator' : 'caller', from: () => s.from, to: () => s.to },
  );
  const silence = (async function* () {
    await new Promise((r) => abort.signal.addEventListener('abort', r));
  })();
  const out = run(silence as never, abort.signal)[Symbol.asyncIterator]();
  const t0 = performance.now();
  queued.push({ type: sttTypes.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [{ text: s.text, language: s.from, startTime: 0, endTime: 1, words: [] }] });
  push?.(undefined);
  const first = await Promise.race([out.next(), new Promise<null>((r) => setTimeout(() => r(null), 15_000))]);
  const ms = performance.now() - t0;
  abort.abort();
  if (!first || !stages) throw new Error(`no audio for "${s.text}" (${mode})`);
  return { ms, stages };
}

const results: Record<string, number[]> = Object.fromEntries(MODES.map((m) => [m, []]));
const requests: Record<string, number> = Object.fromEntries(MODES.map((m) => [m, 0]));
for (let r = 0; r < ROUNDS; r++) {
  for (const s of SENTENCES) {
    // Alternate which goes first, so a provider warming up or slowing down hits both alike.
    for (const k of r % 2 ? [...MODES].reverse() : MODES) {
      const { ms, stages } = await once(s, k);
      results[k]!.push(ms);
      requests[k]! += stages.requests;
      console.log(`  ${k.padEnd(3)} ${String(Math.round(ms)).padStart(5)} ms  (commit ${Math.round(stages.commit)}, llm ${Math.round(stages.llm)}, tts ${Math.round(stages.tts)})  ${s.text}`);
    }
  }
}
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.floor(s.length / 2)]!);
};
const p90 = (xs: number[]) => Math.round([...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.9)]!);
console.log(`\nfinal transcript to first translated audio, unpunctuated, n=${results[MODES[0]!]!.length} each:`);
for (const m of MODES) console.log(`  ${m.padEnd(3)}: p50 ${median(results[m]!)} ms, p90 ${p90(results[m]!)} ms; ${requests[m]} LLM requests`);
console.log(`  saved at the median, ${MODES[0]} to ${MODES.at(-1)}: ${median(results[MODES[0]!]!) - median(results[MODES.at(-1)!]!)} ms`);
// The model and voice clients keep sockets open; the measurement is done.
process.exit(0);
