/**
 * L4 (docs/prd.md), measured: sentences the dose guard checks, through the real cascade, model and voice,
 * from the final transcript to the first translated audio. Speech-to-text is replaced by punctuated final
 * transcripts, so each commits at once and the timing is the guard and the voice. Run it on the code
 * before and after a change to the guarded path.
 *
 *   tsx --env-file=.env eval/interp/guardVoice.ts [rounds=4]
 */
import { initializeLogger, stt as sttTypes } from '@livekit/agents';
import { BUILT_IN, inLang } from '@desk/packs';
import type { Lang } from '@desk/domain';
import { Conversation, cascade, KeptVoices, type StageTimes } from '../../apps/interpreter/src/cascade.ts';
import { makeLLM, makeTTS } from '../../apps/interpreter/src/models.ts';

initializeLogger({ pretty: false, level: 'error' });
const ROUNDS = Number(process.argv[2] ?? 4);
const pack = BUILT_IN.clinic!;
const llm = makeLLM();
const tts = new KeptVoices((l: Lang) => makeTTS({ language: l, voice: inLang(pack, pack.voices, l) }).tts).get;

const SENTENCES: Array<{ from: Lang; to: Lang; text: string }> = [
  { from: 'en', to: 'es', text: 'Take five hundred milligrams twice a day with food.' },
  { from: 'en', to: 'es', text: 'Inject fifteen units of insulin at bedtime.' },
  { from: 'en', to: 'es', text: 'Stop the metformin two days before the procedure.' },
  { from: 'es', to: 'en', text: 'Tomo metformina de ochocientos cincuenta miligramos.' },
  { from: 'es', to: 'en', text: 'Me inyecto quince unidades de insulina por la noche.' },
  { from: 'es', to: 'en', text: 'Ayer tomé dos pastillas de ibuprofeno.' },
];

async function once(s: (typeof SENTENCES)[number]): Promise<{ ms: number; stages: StageTimes }> {
  const abort = new AbortController();
  const queued: unknown[] = [];
  let wake: (() => void) | undefined;
  const stt = {
    async close() {},
    stream: () => ({
      pushFrame() {},
      endInput() {},
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const e = queued.shift();
          if (e) yield e;
          else await new Promise<void>((r) => (wake = r));
        }
      },
    }),
  };
  let stages: StageTimes | undefined;
  const run = cascade(
    { stt: () => stt as never, llm, tts, conversation: new Conversation('es'), onCaption: () => {}, onStages: (t) => (stages = t), pack },
    { speaker: s.from === 'en' ? 'operator' : 'caller', from: () => s.from, to: () => s.to },
  );
  const silence = (async function* () {
    await new Promise((r) => abort.signal.addEventListener('abort', r));
  })();
  const out = run(silence as never, abort.signal)[Symbol.asyncIterator]();
  const t0 = performance.now();
  queued.push({ type: sttTypes.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [{ text: s.text, language: s.from, startTime: 0, endTime: 1, words: [] }] });
  wake?.();
  const first = await Promise.race([out.next(), new Promise<null>((r) => setTimeout(() => r(null), 15_000))]);
  const ms = performance.now() - t0;
  abort.abort();
  if (!first || !stages) throw new Error(`no audio for "${s.text}"`);
  return { ms, stages };
}

const total: number[] = [];
const voice: number[] = [];
for (let r = 0; r < ROUNDS; r++) {
  for (const s of SENTENCES) {
    const { ms, stages } = await once(s);
    total.push(ms);
    voice.push(stages.tts);
    console.log(`  ${String(Math.round(ms)).padStart(5)} ms  (llm+guard ${Math.round(stages.llm)}, tts ${Math.round(stages.tts)})  ${s.text}`);
  }
}
const q = (xs: number[], p: number) => Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!);
console.log(`\nguarded, final transcript to first audio, n=${total.length}: p50 ${q(total, 0.5)} ms, p90 ${q(total, 0.9)} ms`);
console.log(`  tts stage (verdict to first audio): p50 ${q(voice, 0.5)} ms, p90 ${q(voice, 0.9)} ms`);
process.exit(0);
