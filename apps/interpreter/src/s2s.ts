import type { Guard } from '@desk/domain';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import WebSocket from 'ws';
import { SAMPLE_RATE } from './bridge.ts';
import type { Caption, Lang } from './cascade.ts';
import { captionId, type GuardReport, reasonsOf } from './topics.ts';

/**
 * OpenAI's speech-to-speech translation (gpt-realtime-translate), as an alternative engine behind the
 * same leg interface as the cascade: 48 kHz frames in, 48 kHz frames out. Simultaneous, not
 * consecutive: it speaks while the speaker is still talking.
 *
 * What it cannot do here, by design of the API: no prompt or glossary, no choice of voice, and no text
 * before the audio, so the guard cannot hold a wrong dose back. It can only check afterwards and tell
 * the operator (`flag`). That is the trade-off being measured (docs/decisions.md, 12).
 */

const URL = 'wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate';
const RATE = 24_000;
const CHUNK = RATE / 5; // 200 ms: the engine's frame size

type ServerEvent =
  | { type: 'session.created' | 'session.updated' | 'session.closed' }
  | { type: 'session.output_audio.delta'; delta: string; sample_rate?: number }
  | { type: 'session.output_transcript.delta' | 'session.input_transcript.delta'; delta: string }
  | { type: 'error'; error: { type?: string; code?: string; message?: string } };

/** One translation direction: one WebSocket session. */
export class TranslationSession {
  private readonly queue: Int16Array[] = [];
  private wake?: () => void;
  private closed = false;
  private pending = new Int16Array(0);
  /** When the first translated audio arrived, for latency measurements. */
  firstAudioAt?: number;

  private constructor(
    private readonly ws: WebSocket,
    private readonly handlers: { onInput?: (delta: string) => void; onOutput?: (delta: string) => void; onError?: (m: string) => void },
  ) {
    ws.on('message', (raw) => this.receive(JSON.parse(raw.toString()) as ServerEvent));
    ws.on('close', () => this.end());
    ws.on('error', (e) => {
      handlers.onError?.(String(e));
      this.end();
    });
  }

  static async open(opts: {
    to: Lang;
    key: string;
    /** Server-side transcription of the input, for captions and the after-the-fact check. */
    transcribeInput?: boolean;
    /** The service's own noise reduction; off by default because Krisp already cleans the phone leg. */
    noiseReduction?: 'near_field' | 'far_field' | null;
    onInput?: (delta: string) => void;
    onOutput?: (delta: string) => void;
    onError?: (message: string) => void;
  }): Promise<TranslationSession> {
    const ws = new WebSocket(URL, { headers: { Authorization: `Bearer ${opts.key}` } });
    const session = new TranslationSession(ws, opts);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('translation session: no session.created in 10 s')), 10_000);
      ws.once('error', (e) => (clearTimeout(timer), reject(e)));
      session.onReady = () => (clearTimeout(timer), resolve());
    });
    ws.send(
      JSON.stringify({
        type: 'session.update',
        session: {
          audio: {
            input: {
              transcription: opts.transcribeInput === false ? null : { model: 'gpt-realtime-whisper' },
              noise_reduction: opts.noiseReduction ? { type: opts.noiseReduction } : null,
            },
            output: { language: opts.to },
          },
        },
      }),
    );
    return session;
  }

  private onReady?: () => void;

  private receive(ev: ServerEvent) {
    switch (ev.type) {
      case 'session.created':
        this.onReady?.();
        break;
      case 'session.output_audio.delta': {
        const buf = Buffer.from(ev.delta, 'base64');
        this.firstAudioAt ??= performance.now();
        this.queue.push(new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2));
        this.wake?.();
        break;
      }
      case 'session.output_transcript.delta':
        this.handlers.onOutput?.(ev.delta);
        break;
      case 'session.input_transcript.delta':
        this.handlers.onInput?.(ev.delta);
        break;
      case 'error':
        this.handlers.onError?.(`${ev.error.code ?? ev.error.type}: ${ev.error.message}`);
        break;
      case 'session.closed':
        this.end();
        break;
    }
  }

  /** 24 kHz mono PCM16, any length: sent in 200 ms chunks. */
  append(pcm: Int16Array) {
    if (this.closed) return;
    const joined = new Int16Array(this.pending.length + pcm.length);
    joined.set(this.pending);
    joined.set(pcm, this.pending.length);
    let at = 0;
    for (; at + CHUNK <= joined.length; at += CHUNK) {
      const chunk = joined.subarray(at, at + CHUNK);
      this.ws.send(JSON.stringify({ type: 'session.input_audio_buffer.append', audio: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('base64') }));
    }
    this.pending = joined.slice(at);
  }

  /** Translated audio, 24 kHz mono PCM16, as it arrives. */
  async *audio(): AsyncIterable<Int16Array> {
    for (;;) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = undefined;
    }
  }

  /** Flushes what was sent, waits for the last output (at most `ms`), then closes. */
  async close(ms = 5000): Promise<void> {
    if (this.closed) return;
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'session.close' }));
      await new Promise<void>((r) => {
        const t = setTimeout(r, ms);
        this.ws.once('close', () => (clearTimeout(t), r()));
        const done = () => (clearTimeout(t), r());
        this.closeWaiters.push(done);
      });
    }
    this.end();
    this.ws.close();
  }
  private readonly closeWaiters: Array<() => void> = [];

  private end() {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.closeWaiters.splice(0)) w();
    this.wake?.();
  }
}

/**
 * Transcript deltas, cut into segments at pauses. The API marks no segment boundaries, so a segment
 * ends after `gapMs` without a delta.
 */
export class Segments {
  private text = '';
  private timer?: NodeJS.Timeout;
  private n = 0;
  constructor(
    private readonly onSegment: (index: number, text: string, final: boolean) => void,
    private readonly gapMs = 900,
  ) {}
  push(delta: string) {
    this.text += delta;
    this.onSegment(this.n, this.text.trim(), false);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.gapMs);
  }
  flush() {
    clearTimeout(this.timer);
    if (!this.text.trim()) return;
    this.onSegment(this.n++, this.text.trim(), true);
    this.text = '';
  }
}

/**
 * One direction through speech-to-speech translation, as a leg's `process`. Captions come from the
 * service's own transcripts; numbers are compared only after they were spoken.
 */
export function s2s(opts: {
  key: string;
  speaker: Caption['speaker'];
  from: () => Lang | undefined;
  to: () => Lang;
  onCaption: (c: Caption) => void;
  /** Caption ids for this direction start here, apart from the other direction's. */
  idBase: number;
  /** This interpreter's attempt, for caption ids. */
  attempt?: number;
  onFirstAudio?: () => void;
  /** A segment whose numbers differ, found after it was spoken. */
  onGuardReport?: (g: GuardReport) => void;
  /** The call's guard, from its pack. */
  guard: Guard;
}) {
  const attempt = opts.attempt ?? 0;
  const idOf = (i: number) => captionId(attempt, opts.idBase + i);
  return async function* (frames: AsyncIterable<AudioFrame>, signal: AbortSignal): AsyncIterable<AudioFrame> {
    const to = opts.to();
    const sources: string[] = [];
    const targets: string[] = [];
    // After the fact: once a segment has both its source and its translation, compare the numbers.
    const check = (i: number) => {
      const src = sources[i];
      const out = targets[i];
      const from = opts.from();
      if (src === undefined || out === undefined || !from) return;
      const r = opts.guard.compare(opts.guard.extract(src, from), opts.guard.extract(out, to));
      if (r.blocking.length) {
        opts.onCaption({ speaker: opts.speaker, kind: 'flag', language: to, text: `already spoken, not checked first: ${r.blocking.join('; ')}. Read it back.`, id: idOf(i) });
        opts.onGuardReport?.({ captionId: idOf(i), attempt, direction: opts.speaker, outcome: 'voiced', kind: 's2s', reasons: reasonsOf(r.found.filter((f) => f.blocking)) });
      }
    };
    const input = new Segments((i, text, final) => {
      opts.onCaption({ speaker: opts.speaker, kind: final ? 'source' : 'interim', language: opts.from() ?? 'und', text, id: final ? idOf(i) : captionId(attempt, 0) });
      if (final) {
        sources[i] = text;
        check(i);
      }
    });
    const output = new Segments((i, text, final) => {
      if (!final) return;
      targets[i] = text;
      opts.onCaption({ speaker: opts.speaker, kind: 'translation', language: to, text, id: idOf(i) });
      check(i);
    });
    const session = await TranslationSession.open({
      to,
      key: opts.key,
      onInput: (d) => input.push(d),
      onOutput: (d) => output.push(d),
      onError: (m) => console.warn(`s2s ${opts.speaker}: ${m}`),
    });
    const down = new AudioResampler(SAMPLE_RATE, RATE, 1);
    const up = new AudioResampler(RATE, SAMPLE_RATE, 1);
    signal.addEventListener('abort', () => void session.close(1000), { once: true });
    // The service treats gaps as contiguous time, so every frame goes, silence included.
    void (async () => {
      for await (const f of frames) {
        if (signal.aborted) break;
        for (const r of f.sampleRate === RATE ? [f] : down.push(f)) session.append(r.data);
      }
    })().catch(() => {});
    let first = true;
    try {
      for await (const pcm of session.audio()) {
        if (first) {
          first = false;
          opts.onFirstAudio?.();
        }
        for (const r of up.push(new AudioFrame(pcm, RATE, 1, pcm.length))) yield r;
      }
    } finally {
      input.flush();
      output.flush();
      await session.close(1000);
    }
  };
}
