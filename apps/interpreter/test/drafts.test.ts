/**
 * L1 (docs/prd.md): a sentence without end punctuation is translated and voiced while the interpreter
 * waits to commit it. Fakes for speech-to-text, the model and the voice; the real cascade, guard and
 * commit timer. What must hold: nothing is heard before the commit; a draft of words that then changed
 * is closed and never captioned, remembered or played; a guarded draft that fails is never voiced.
 */
import { stt as sttTypes } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, expect, it } from 'vitest';
import { type Caption, Conversation, cascade, type StageTimes } from '../src/cascade.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The model: answers each request with `translate(source)` after `delayMs`, and counts what it was asked and closed. */
function fakeLLM(translate: (source: string) => string, delayMs = 40) {
  const asked: string[] = [];
  const told: string[] = []; // each request's system lines, joined
  let closed = 0;
  const llm = {
    chat({ chatCtx }: { chatCtx: { items: Array<{ role?: string; content?: unknown[] }> } }) {
      const source = String(chatCtx.items.filter((i) => i.role === 'user').at(-1)?.content?.[0] ?? '');
      asked.push(source);
      told.push(chatCtx.items.filter((i) => i.role === 'system').map((i) => String(i.content?.[0] ?? '')).join(' / '));
      let stop = false;
      return {
        close() {
          if (!stop) closed++;
          stop = true;
        },
        async *[Symbol.asyncIterator]() {
          await sleep(delayMs);
          if (stop) return;
          yield { delta: { content: translate(source) } };
        },
      };
    },
  };
  return { llm, asked, told, get closed() { return closed; } };
}

/** The voice: one short frame per sentence, `delayMs` after its text ends. Counts streams closed early. */
function fakeTTS(delayMs = 30) {
  let closed = 0;
  let voicesClosed = 0;
  const tts = () => ({
    async close() {
      voicesClosed++;
    },
    stream() {
      let ended = false;
      let stop = false;
      let wake: (() => void) | undefined;
      return {
        pushText() {},
        flush() {},
        endInput() {
          ended = true;
          wake?.();
        },
        close() {
          if (!stop && !ended) closed++;
          stop = true;
          wake?.();
        },
        async *[Symbol.asyncIterator]() {
          while (!ended && !stop) await new Promise<void>((r) => (wake = r));
          if (stop) return;
          await sleep(delayMs);
          if (stop) return;
          yield { frame: new AudioFrame(new Int16Array(480), 48000, 1, 480) };
        },
      };
    },
  });
  return { tts, get closed() { return closed; }, get voicesClosed() { return voicesClosed; } };
}

/** Speech-to-text whose final transcripts the test sends. */
function fakeSTT() {
  const events: unknown[] = [];
  let wake: (() => void) | undefined;
  let t = 0;
  return {
    stt: () => ({
      async close() {},
      stream: () => ({
        pushFrame() {},
        endInput() {},
        async *[Symbol.asyncIterator]() {
          for (;;) {
            const e = events.shift();
            if (e) yield e;
            else await new Promise<void>((r) => (wake = r));
          }
        },
      }),
    }),
    final(text: string) {
      t += 1;
      events.push({ type: sttTypes.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [{ text, language: 'en', startTime: t - 1, endTime: t, words: [] }] });
      wake?.();
    },
  };
}

const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

function start(opts: { drafts?: boolean; translate?: (s: string) => string } = {}) {
  const stt = fakeSTT();
  const model = fakeLLM(opts.translate ?? ((s) => `ES(${s})`));
  const voice = fakeTTS();
  const captions: Caption[] = [];
  const stages: StageTimes[] = [];
  const conversation = new Conversation('es');
  const abort = new AbortController();
  stops.push(() => abort.abort());
  const heard: number[] = []; // when each translated sentence started playing
  const played = { frames: 0 }; // every frame played, from any sentence
  const run = cascade(
    {
      stt: stt.stt as never,
      llm: model.llm as never,
      tts: voice.tts as never,
      conversation,
      onCaption: (c) => captions.push(c),
      onStages: (t) => stages.push(t),
      commitAfterMs: 150,
      ...(opts.drafts === undefined ? {} : { drafts: opts.drafts }),
    },
    { speaker: 'operator', from: () => 'en', to: () => 'es' },
  );
  const silence = (async function* () {
    await new Promise((r) => abort.signal.addEventListener('abort', r));
  })();
  void (async () => {
    let id = '';
    for await (const _ of run(silence as never, abort.signal)) {
      const now = performance.now();
      played.frames++;
      if (stages.length > heard.length) heard.push(now);
      void id;
      id = '';
    }
  })();
  return { stt, model, voice, captions, stages, conversation, heard, played };
}

it('translates while waiting to commit, and plays the held audio only once the sentence commits', async () => {
  const c = start();
  const finalAt = performance.now();
  c.stt.final('I will be there tomorrow');
  await sleep(100); // the draft's translation and voice are done; the commit (150 ms of quiet) is not
  expect(c.model.asked).toEqual(['I will be there tomorrow']);
  expect(c.heard).toEqual([]); // nothing heard before the commit
  expect(c.captions.map((x) => x.kind)).toEqual([]); // nor captioned
  await sleep(150);
  expect(c.heard).toHaveLength(1);
  expect(c.heard[0]! - finalAt).toBeLessThan(150 + 60); // at the commit, not commit + model + voice
  expect(c.stages[0]).toMatchObject({ drafted: 1, requests: 1, llm: 0, tts: 0 });
  // Source first, then its translation: the draft's held caption is released after the commit's.
  expect(c.captions.map((x) => [x.kind, x.text])).toEqual([
    ['source', 'I will be there tomorrow'],
    ['translation', 'ES(I will be there tomorrow)'],
  ]);
  expect(c.captions[0]!.id).toBe(c.captions[1]!.id);
});

it('when more words come before the commit, closes the draft and translates the longer sentence', async () => {
  const c = start();
  c.stt.final('I need');
  await sleep(20); // the first draft is still waiting on the model
  c.stt.final('my prescription refilled');
  await sleep(300);
  expect(c.model.asked).toEqual(['I need', 'I need my prescription refilled']);
  expect(c.model.closed).toBe(1); // the first draft's request was closed, not left running
  expect(c.heard).toHaveLength(1);
  expect(c.stages[0]).toMatchObject({ drafted: 1, requests: 2 });
  // The words that changed were never captioned, nor given to the translator as context.
  expect(c.captions.map((x) => x.text)).toEqual(['I need my prescription refilled', 'ES(I need my prescription refilled)']);
  expect(c.conversation.recent()).not.toMatch(/: I need$/m);
});

it('a guarded draft that fails the check is never voiced, and says so only after the commit', async () => {
  const c = start({ translate: (s) => (/500/.test(s) ? 'Tome 50 miligramos' : `ES(${s})`) });
  c.stt.final('Take 500 milligrams');
  await sleep(120);
  expect(c.captions).toEqual([]); // the guard's verdict is held with the draft
  await sleep(200);
  expect(c.heard).toEqual([]);
  expect(c.model.asked).toHaveLength(2); // the guard's retry, as for any guarded sentence
  expect(c.captions.map((x) => x.kind)).toEqual(['source', 'blocked']);
});

it('with drafts off, nothing starts before the commit', async () => {
  const c = start({ drafts: false });
  c.stt.final('I will be there tomorrow');
  await sleep(100);
  expect(c.model.asked).toEqual([]);
  await sleep(250);
  expect(c.heard).toHaveLength(1);
  expect(c.stages[0]).toMatchObject({ drafted: 0, requests: 1 });
});

it('the rest of a sentence a pause cut in two is translated as its continuation (eval/interp/negationSplit.ts)', async () => {
  const c = start();
  c.stt.final('I take the pill in the morning');
  await sleep(250); // committed on its own after the quiet spell
  c.stt.final('not at night');
  await sleep(300);
  expect(c.model.asked).toEqual(['I take the pill in the morning', 'not at night']);
  expect(c.model.told[0]).not.toMatch(/paused in the middle/);
  expect(c.model.told[1]).toMatch(/paused in the middle of a sentence[^]*"I take the pill in the morning"/);
});

it('a sentence that ended with punctuation is not continued', async () => {
  const c = start();
  c.stt.final('I take the pill in the morning.');
  await sleep(100);
  c.stt.final('Not at night');
  await sleep(300);
  expect(c.model.told[1]).not.toMatch(/paused in the middle/);
});

it('a negation waits for its verb, and a bare "no" is still voiced after about 1.5 s', async () => {
  const c = start();
  c.stt.final('I do not');
  await sleep(600); // past the usual quiet spell: still waiting for the verb
  expect(c.model.asked).toEqual([]); // no draft of a lone negation either
  c.stt.final('want the morning slot.');
  await sleep(200);
  expect(c.model.asked).toEqual(['I do not want the morning slot.']); // one sentence, negation and verb together

  const d = start();
  const at = performance.now();
  d.stt.final("I don't");
  await sleep(1400);
  expect(d.heard).toEqual([]);
  await sleep(400);
  expect(d.heard).toHaveLength(1);
  expect(d.heard[0]! - at).toBeLessThan(1800); // not the 4 s cap
}, 10_000);

it('L3: the cascade never closes the voice it was given; the call keeps it and closes it at the end', async () => {
  const c = start();
  c.stt.final('I will be there tomorrow.');
  c.stt.final('Thank you.');
  await sleep(300);
  expect(c.heard).toHaveLength(2);
  expect(c.voice.voicesClosed).toBe(0);
});

it('L3: KeptVoices gives one voice per language and closes them all', async () => {
  const { KeptVoices } = await import('../src/cascade.ts');
  let made = 0;
  let closed = 0;
  const kept = new KeptVoices(() => (made++, { close: async () => void closed++ }) as never);
  expect(kept.get('es')).toBe(kept.get('es'));
  expect(kept.get('en')).not.toBe(kept.get('es'));
  expect(made).toBe(2);
  await kept.close();
  expect(closed).toBe(2);
  kept.get('es'); // after the close, a new one (a call that goes on is not left mute)
  expect(made).toBe(3);
});

it('a guarded attempt that fails the check is never heard; only the retry that passes is', async () => {
  let n = 0;
  const c = start({ translate: (s) => (/500/.test(s) ? (n++ === 0 ? 'Tome 50 miligramos.' : 'Tome 500 miligramos.') : `ES(${s})`) });
  c.stt.final('Take 500 milligrams.');
  await sleep(400);
  expect(c.model.asked).toHaveLength(2);
  expect(c.heard).toHaveLength(1);
  expect(c.played.frames).toBe(1);
  expect(c.captions.filter((x) => x.kind === 'translation').map((x) => x.text)).toEqual(['Tome 500 miligramos.']);
});
