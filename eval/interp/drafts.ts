/**
 * L1 (docs/prd.md), measured: how long a sentence without end punctuation takes from its final
 * transcript to the first translated audio, with drafts on and off, through the real cascade, the real
 * translation model and the real voice. Speech-to-text is replaced by final transcripts sent at once,
 * so the only difference between the two runs is whether translation starts during the commit wait.
 *
 *   tsx --env-file=.env eval/interp/drafts.ts [rounds=3]
 *
 * The simulated call (`pnpm eval:call`) rarely meets this case: the recognizer punctuates clean
 * synthesized speech, so almost every sentence commits at once. Real callers trail off more.
 */
import { initializeLogger, stt as sttTypes } from '@livekit/agents';
import { BUILT_IN, inLang } from '@desk/packs';
import { Conversation, cascade, type StageTimes } from '../../apps/interpreter/src/cascade.ts';
import { makeLLM, makeTTS } from '../../apps/interpreter/src/models.ts';
import type { Lang } from '@desk/domain';

initializeLogger({ pretty: false, level: 'error' });
const ROUNDS = Number(process.argv[2] ?? 3);
const pack = BUILT_IN.clinic!;
const llm = makeLLM();
const tts = (l: Lang) => makeTTS({ language: l, voice: inLang(pack, pack.voices, l) }).tts;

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
async function once(s: (typeof SENTENCES)[number], drafts: boolean): Promise<{ ms: number; stages: StageTimes }> {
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
    { stt: () => stt as never, llm, tts, conversation: new Conversation(s.from === 'es' ? 'es' : 'es'), onCaption: () => {}, onStages: (t) => (stages = t), pack, drafts },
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
  if (!first || !stages) throw new Error(`no audio for "${s.text}" (drafts ${drafts ? 'on' : 'off'})`);
  return { ms, stages };
}

const results: Record<'on' | 'off', number[]> = { on: [], off: [] };
let requests = { on: 0, off: 0 };
for (let r = 0; r < ROUNDS; r++) {
  for (const s of SENTENCES) {
    // Alternate which goes first, so a provider warming up or slowing down hits both alike.
    for (const drafts of r % 2 ? [true, false] : [false, true]) {
      const { ms, stages } = await once(s, drafts);
      const k = drafts ? 'on' : 'off';
      results[k].push(ms);
      requests[k] += stages.requests;
      console.log(`  ${k.padEnd(3)} ${String(Math.round(ms)).padStart(5)} ms  (commit ${Math.round(stages.commit)}, llm ${Math.round(stages.llm)}, tts ${Math.round(stages.tts)})  ${s.text}`);
    }
  }
}
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.floor(s.length / 2)]!);
};
const p90 = (xs: number[]) => Math.round([...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.9)]!);
console.log(`\nfinal transcript to first translated audio, unpunctuated, n=${results.on.length} each (commit wait 700 ms):`);
console.log(`  drafts off: p50 ${median(results.off)} ms, p90 ${p90(results.off)} ms; ${requests.off} LLM requests`);
console.log(`  drafts on:  p50 ${median(results.on)} ms, p90 ${p90(results.on)} ms; ${requests.on} LLM requests`);
console.log(`  saved at the median: ${median(results.off) - median(results.on)} ms`);
