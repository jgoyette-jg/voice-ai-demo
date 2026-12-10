/**
 * In person (docs/in-person.md): a push-to-talk release ends the speaker's turn. Fakes for
 * speech-to-text, the model and the voice; the real cascade and commit timer. What must hold: the
 * release asks the speech-to-text to flush; what was heard is committed as soon as the flush answers,
 * without the waits for a sentence's rest (a trailing negation waits 1.5 s on a call); the flushed tail
 * joins its turn; and a release the speech-to-text never answers still commits, TURN_SETTLE_MS later.
 */
import { stt as sttTypes } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, expect, it } from 'vitest';
import { Floor } from '../src/floor.ts';
import { type Caption, Conversation, cascade, TURN_SETTLE_MS } from '../src/cascade.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Each request's system lines, joined: a continuation is told to the model there (translate.ts). */
const told: string[] = [];
const llm = {
  chat({ chatCtx }: { chatCtx: { items: Array<{ role?: string; content?: unknown[] }> } }) {
    const source = String(chatCtx.items.filter((i) => i.role === 'user').at(-1)?.content?.[0] ?? '');
    told.push(chatCtx.items.filter((i) => i.role === 'system').map((i) => String(i.content?.[0] ?? '')).join(' / '));
    return {
      close() {},
      async *[Symbol.asyncIterator]() {
        await sleep(10);
        yield { delta: { content: `EN(${source})` } };
      },
    };
  },
};

const tts = () => ({
  async close() {},
  stream() {
    let ended = false;
    let wake: (() => void) | undefined;
    return {
      pushText() {},
      flush() {},
      endInput() {
        ended = true;
        wake?.();
      },
      close() {
        ended = true;
        wake?.();
      },
      async *[Symbol.asyncIterator]() {
        while (!ended) await new Promise<void>((r) => (wake = r));
        yield { frame: new AudioFrame(new Int16Array(480), 48000, 1, 480) };
      },
    };
  },
});

/** Speech-to-text whose transcripts the test sends; counts flushes. */
function fakeSTT() {
  const events: unknown[] = [];
  let wake: (() => void) | undefined;
  let t = 0;
  const s = {
    flushes: 0,
    stt: () => ({
      async close() {},
      stream: () => ({
        pushFrame() {},
        endInput() {},
        flush() {
          s.flushes++;
        },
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
      events.push({ type: sttTypes.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [{ text, language: 'es', startTime: t - 1, endTime: t, words: [] }] });
      wake?.();
    },
  };
  return s;
}

const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  told.length = 0;
});

/** The patient's lane of an in-person session, and a button to let go of. */
function patientLane(floor?: Floor) {
  const stt = fakeSTT();
  const captions: Caption[] = [];
  const abort = new AbortController();
  const frames = { n: 0 };
  stops.push(() => abort.abort());
  let on: ((phase: 'start' | 'end') => void) | undefined;
  const run = cascade(
    {
      stt: stt.stt as never,
      llm: llm as never,
      tts: tts as never,
      conversation: new Conversation('es'),
      onCaption: (c) => captions.push(c),
      onStages: () => {},
      // As the worker runs it: a call would wait this long on a plain piece, 1.5 s on a negated one.
      commitAfterMs: 700,
      commitCompleteMs: 300,
    },
    {
      speaker: 'caller',
      from: () => 'es',
      to: () => 'en',
      turns: (cb) => {
        on = cb;
        return () => (on = undefined);
      },
      ...(floor ? { floor } : {}),
    },
  );
  const silence = (async function* () {
    await new Promise((r) => abort.signal.addEventListener('abort', r));
  })();
  void (async () => {
    for await (const _ of run(silence as never, abort.signal)) frames.n++;
  })();
  const sources = () => captions.filter((c) => c.kind === 'source').map((c) => c.text);
  const interim = () => captions.filter((c) => c.kind === 'interim').at(-1)?.text;
  return { stt, sources, interim, frames, press: () => on?.('start'), release: () => on?.('end') };
}

it('a release commits what was heard as soon as the flush answers, without the wait for a negation', async () => {
  const lane = patientLane();
  lane.stt.final('Ya no'); // on a call: 1.5 s for its verb
  await sleep(20);
  lane.release();
  expect(lane.stt.flushes).toBe(1);
  lane.stt.final(''); // the flush's answer: nothing more
  await sleep(20);
  expect(lane.sources()).toEqual(['Ya no']);
});

it('the flushed tail joins its turn, and is committed with it', async () => {
  const lane = patientLane();
  lane.stt.final('Tomo quinientos');
  await sleep(20);
  lane.release();
  lane.stt.final('miligramos');
  await sleep(200);
  expect(lane.sources()).toEqual(['Tomo quinientos miligramos']);
});

it('a release the speech-to-text never answers still commits, at most TURN_SETTLE_MS later', async () => {
  const lane = patientLane();
  lane.stt.final('Me duele la cabeza desde ayer'); // reads complete: on a call, 300 ms
  lane.stt.final('y la'); // hangs on a connector: on a call, up to the 4 s cap
  await sleep(20);
  lane.release();
  await sleep(TURN_SETTLE_MS - 100);
  expect(lane.sources()).toEqual([]);
  await sleep(200);
  expect(lane.sources()).toEqual(['Me duele la cabeza desde ayer y la']);
});

it('a finished turn is not the start of the next: its words are not carried on as a continuation', async () => {
  const lane = patientLane();
  lane.stt.final('No tengo');
  await sleep(20);
  lane.release();
  lane.stt.final('');
  await sleep(20);
  lane.stt.final('Tengo frío.');
  await sleep(50);
  expect(lane.sources()).toEqual(['No tengo', 'Tengo frío.']);
  expect(told.at(-1)).not.toContain('paused in the middle of a sentence');
});

it('everything said in one hold is one line and one translation, whatever its periods and pauses', async () => {
  const lane = patientLane();
  lane.press();
  lane.stt.final('Me duele la cabeza.');
  lane.stt.final('Me duele desde el');
  await sleep(900); // on a call, long enough to commit both
  lane.stt.final('martes.');
  await sleep(50);
  expect(lane.sources()).toEqual([]);
  expect(told).toEqual([]);
  expect(lane.interim()).toBe('Me duele la cabeza. Me duele desde el martes.');
  lane.release();
  lane.stt.final('');
  await sleep(50);
  expect(lane.sources()).toEqual(['Me duele la cabeza. Me duele desde el martes.']);
  expect(told).toHaveLength(1);
});

it('two pieces that arrive after the release are still one line', async () => {
  const lane = patientLane();
  lane.press();
  lane.release();
  lane.stt.final('Sí, gracias.');
  await sleep(20);
  lane.stt.final('Estoy bien.');
  await sleep(250);
  expect(lane.sources()).toEqual(['Sí, gracias. Estoy bien.']);
});

it('words that come long after a release are not kept waiting for the next one', async () => {
  const lane = patientLane();
  lane.press();
  lane.release();
  await sleep(TURN_SETTLE_MS + 50);
  lane.stt.final('Sí, gracias.');
  await sleep(50);
  expect(lane.sources()).toEqual(['Sí, gracias.']);
});

it("a translation waits while the other person is holding their button, and plays once they let go", async () => {
  const floor = new Floor();
  const lane = patientLane(floor);
  floor.start('staff');
  lane.stt.final('Me duele la cabeza.');
  await sleep(80);
  expect(told).toHaveLength(1);
  expect(lane.frames.n).toBe(0);
  floor.end('staff');
  await sleep(20);
  expect(lane.frames.n).toBe(1);
});
