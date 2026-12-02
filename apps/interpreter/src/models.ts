/**
 * Where every model comes from: the one place that decides (decisions.md, 16).
 *
 *   MODELS=inference (default)  LiveKit Inference: one key, one bill, one concurrency pool.
 *   MODELS=direct               Each provider with its own key, billed by that provider.
 *
 * Direct, by role (a provider with no key is skipped; a role with none left is an error at start):
 *   speech-to-text  Deepgram Nova-3                    DEEPGRAM_API_KEY
 *   LLM             Gemma 4 31B on Google AI Studio    GOOGLE_API_KEY
 *                   Gemma 4 31B on Cerebras            CEREBRAS_API_KEY
 *                   GPT-5.4 mini on OpenAI             OPENAI_API_KEY
 *                   (order: LLM_ORDER, default google,cerebras,openai)
 *   text-to-speech  Inworld TTS 2 Flash                INWORLD_API_KEY
 *                   OpenAI gpt-4o-mini-tts (fallback)  OPENAI_API_KEY
 *
 * Every model is watched for a credits or quota refusal (inference.ts), which the call screen shows.
 */
import { inference, llm, stt, tts } from '@livekit/agents';
import * as cerebras from '@livekit/agents-plugin-cerebras';
import * as deepgram from '@livekit/agents-plugin-deepgram';
import * as google from '@livekit/agents-plugin-google';
import * as inworld from '@livekit/agents-plugin-inworld';
import * as openai from '@livekit/agents-plugin-openai';
import { watchModel } from './inference.ts';

export type ModelSource = 'inference' | 'direct';
export const modelSource = (env: NodeJS.ProcessEnv = process.env): ModelSource => (env.MODELS === 'direct' ? 'direct' : 'inference');

/** A role has no provider with a key: the worker cannot serve calls, so it says which key is missing. */
export class ModelsUnavailable extends Error {}

const has = (env: NodeJS.ProcessEnv, key: string) => !!env[key]?.trim();

// ---- Speech-to-text ------------------------------------------------------------------------------

export interface SttOptions {
  /** 'en', 'es', or 'multi' (the intake, before it knows the caller's language). */
  language: string;
  /** Terms prompted to the recognizer: the guard cannot catch a medication name misheard before translation. */
  keyterms?: string[];
  /** Speaker labels on the caller's line: a family member on speakerphone shows as another voice (a hint only). */
  diarize?: boolean;
}

export function makeSTT(o: SttOptions, env: NodeJS.ProcessEnv = process.env): stt.STT {
  if (modelSource(env) === 'inference') {
    return watchModel(
      new inference.STT({
        model: 'deepgram/nova-3',
        language: o.language as never,
        modelOptions: { ...(o.keyterms?.length ? { keyterm: o.keyterms } : {}), ...(o.diarize ? { diarize: true } : {}) },
        fallback: 'deepgram/flux-general-multi',
      }),
    );
  }
  if (!has(env, 'DEEPGRAM_API_KEY')) throw new ModelsUnavailable('speech-to-text needs DEEPGRAM_API_KEY (MODELS=direct)');
  // Speaker ids need patches/@livekit__agents-plugin-deepgram@1.10.1.patch: the plugin dropped them.
  return watchModel(new deepgram.STT({ apiKey: env.DEEPGRAM_API_KEY, model: 'nova-3', language: o.language, keyterm: o.keyterms ?? [], diarize: !!o.diarize }));
}

// ---- LLM -----------------------------------------------------------------------------------------

type LlmProvider = 'google' | 'cerebras' | 'openai';
const LLM_KEYS: Record<LlmProvider, string> = { google: 'GOOGLE_API_KEY', cerebras: 'CEREBRAS_API_KEY', openai: 'OPENAI_API_KEY' };

export function llmOrder(env: NodeJS.ProcessEnv = process.env): LlmProvider[] {
  const asked = (env.LLM_ORDER ?? 'google,cerebras,openai').split(',').map((s) => s.trim()) as LlmProvider[];
  return asked.filter((p) => p in LLM_KEYS && has(env, LLM_KEYS[p]));
}

function directLLM(p: LlmProvider, env: NodeJS.ProcessEnv = process.env): llm.LLM {
  switch (p) {
    // Gemma 4 thinks before answering unless told not to; a translator cannot wait for that.
    case 'google':
      return new google.LLM({ apiKey: env.GOOGLE_API_KEY, model: 'gemma-4-31b-it', thinkingConfig: { thinkingLevel: 'MINIMAL' as never } });
    case 'cerebras':
      return new cerebras.LLM({ apiKey: env.CEREBRAS_API_KEY, model: 'gemma-4-31b' });
    case 'openai':
      return new openai.LLM({ apiKey: env.OPENAI_API_KEY, model: 'gpt-5.4-mini', reasoningEffort: 'none' as never });
  }
}

/** One provider's LLM on its own, unwatched (preflight probes each). */
export const llmFor = (p: LlmProvider, env: NodeJS.ProcessEnv = process.env): llm.LLM => directLLM(p, env);
export type { LlmProvider };

/** The LLM chain: each provider in order, falling back to the next. `low` marks bulk eval traffic (Inference only). */
export function makeLLM(o: { low?: boolean } = {}, env: NodeJS.ProcessEnv = process.env): llm.LLM {
  if (modelSource(env) === 'inference') {
    return new llm.FallbackAdapter({
      llms: [
        watchModel(new inference.LLM({ model: 'google/gemma-4-31b-it', ...(o.low ? { inferenceClass: 'low' as const } : {}) })),
        watchModel(new inference.LLM({ model: 'openai/gpt-5.4-mini', modelOptions: { reasoning_effort: 'none' } })),
      ],
    });
  }
  const order = llmOrder(env);
  if (!order.length) throw new ModelsUnavailable('the LLM needs GOOGLE_API_KEY, CEREBRAS_API_KEY or OPENAI_API_KEY (MODELS=direct)');
  const llms = order.map((p) => watchModel(directLLM(p, env)));
  return llms.length === 1 ? llms[0]! : new llm.FallbackAdapter({ llms });
}

// ---- Text-to-speech ------------------------------------------------------------------------------

export interface Voice {
  tts: tts.TTS;
  /** Switch language and voice on the live object (the intake, when a caller answers in Spanish). */
  setVoice(language: string, voice: string): void;
}

/** OpenAI voices speak any language; one that reads well in English and Spanish. */
const OPENAI_FALLBACK_VOICE = 'ash';

/** One OpenAI voice, direct (the agents' fallback provider), for evals and the scripted caller. */
export function openaiVoice(model: string, voice: string, env: NodeJS.ProcessEnv = process.env): tts.TTS {
  if (!has(env, 'OPENAI_API_KEY')) throw new ModelsUnavailable('an OpenAI voice needs OPENAI_API_KEY');
  return new openai.TTS({ apiKey: env.OPENAI_API_KEY, model, voice: voice as never });
}

export function makeTTS(o: { language: string; voice: string }, env: NodeJS.ProcessEnv = process.env): Voice {
  if (modelSource(env) === 'inference') {
    const t = watchModel(new inference.TTS({ model: 'inworld/inworld-tts-2-flash', voice: o.voice, language: o.language as never, fallback: 'assemblyai/assemblyai-tts-1' }));
    return { tts: t, setVoice: (language, voice) => t.updateOptions({ voice, language: language as never }) };
  }
  const primary = has(env, 'INWORLD_API_KEY') ? watchModel(new inworld.TTS({ apiKey: env.INWORLD_API_KEY, model: 'inworld-tts-2-flash', voice: o.voice, language: o.language })) : undefined;
  const fallback = has(env, 'OPENAI_API_KEY') ? watchModel(new openai.TTS({ apiKey: env.OPENAI_API_KEY, model: 'gpt-4o-mini-tts', voice: OPENAI_FALLBACK_VOICE as never })) : undefined;
  const all = [primary, fallback].filter((x): x is NonNullable<typeof x> => !!x);
  if (!all.length) throw new ModelsUnavailable('text-to-speech needs INWORLD_API_KEY or OPENAI_API_KEY (MODELS=direct)');
  return {
    // Always through the adapter, even with one voice: OpenAI's cannot stream on its own, and the
    // adapter streams it sentence by sentence. Alone, the interpreter's stream() threw and nothing was spoken.
    tts: new tts.FallbackAdapter({ ttsInstances: all }),
    // The fallback's voice speaks whatever language it is given; only Inworld's voice is per language.
    setVoice: (language, voice) => primary?.updateOptions({ voice, language }),
  };
}

// ---- Answering-machine detection -----------------------------------------------------------------

/**
 * The model that classifies an outbound call's greeting (human, voicemail, ...). A model LiveKit
 * benchmarked for this (the SDK's EVALUATED_LLM_MODELS), not the call's own chain: GPT-5.4 mini is not
 * on that list, and it called "¿Diga?" uncertain, which made the person wait out a 20 s timeout.
 * undefined: the SDK's own default (Gemini 3.1 Flash-Lite through LiveKit Inference).
 */
export function makeAmdLLM(env: NodeJS.ProcessEnv = process.env): llm.LLM | undefined {
  if (modelSource(env) === 'inference') return undefined;
  if (has(env, 'OPENAI_API_KEY')) return watchModel(new openai.LLM({ apiKey: env.OPENAI_API_KEY, model: 'gpt-4.1-mini' }));
  if (has(env, 'GOOGLE_API_KEY')) return watchModel(new google.LLM({ apiKey: env.GOOGLE_API_KEY, model: 'gemini-3.1-flash-lite' }));
  return undefined;
}

/** An Inworld voice by model name, for the eval harness's simulated callers (eval/models/synth.ts). */
export const inworldVoice = (model: string, voice: string, language: string): tts.TTS => new inworld.TTS({ model, voice, language });

// ---- What is in use, for logs and preflight ------------------------------------------------------

export function describeModels(env: NodeJS.ProcessEnv = process.env): string {
  if (modelSource(env) === 'inference') return 'LiveKit Inference: Deepgram Nova-3, Gemma 4 31B then GPT-5.4 mini, Inworld TTS 2 Flash';
  const voice = [has(env, 'INWORLD_API_KEY') && 'Inworld TTS 2 Flash', has(env, 'OPENAI_API_KEY') && 'OpenAI gpt-4o-mini-tts'].filter(Boolean).join(' then ');
  const llms = llmOrder(env).map((p) => ({ google: 'Gemma 4 31B (Google)', cerebras: 'Gemma 4 31B (Cerebras)', openai: 'GPT-5.4 mini (OpenAI)' })[p]).join(' then ');
  return `direct: ${has(env, 'DEEPGRAM_API_KEY') ? 'Deepgram Nova-3' : 'NO speech-to-text'}, ${llms || 'NO LLM'}, ${voice || 'NO voice'}`;
}
