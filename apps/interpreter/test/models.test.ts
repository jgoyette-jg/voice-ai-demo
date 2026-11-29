import { initializeLogger } from '@livekit/agents';
import { describe, expect, it } from 'vitest';
import { describeModels, llmOrder, makeLLM, makeSTT, makeTTS, modelSource, ModelsUnavailable } from '../src/models.ts';

initializeLogger({ pretty: false, level: 'fatal' });
// Fake keys: constructing a model object makes no request.
const ALL = { MODELS: 'direct', DEEPGRAM_API_KEY: 'd', INWORLD_API_KEY: 'i', GOOGLE_API_KEY: 'g', CEREBRAS_API_KEY: 'c', OPENAI_API_KEY: 'o' };

describe('where models come from (models.ts)', () => {
  it('stays on LiveKit Inference unless told otherwise', () => {
    expect(modelSource({})).toBe('inference');
    expect(modelSource({ MODELS: 'direct' })).toBe('direct');
    expect(describeModels({})).toMatch(/^LiveKit Inference/);
  });

  it('builds every role from provider keys', () => {
    expect(makeSTT({ language: 'es', keyterms: ['metformina'], diarize: true }, ALL).label).toMatch(/deepgram/i);
    expect(makeLLM({}, ALL)).toBeDefined();
    expect(makeTTS({ language: 'es', voice: 'Diego' }, ALL).tts).toBeDefined();
    expect(describeModels(ALL)).toBe('direct: Deepgram Nova-3, Gemma 4 31B (Google) then Gemma 4 31B (Cerebras) then GPT-5.4 mini (OpenAI), Inworld TTS 2 Flash then OpenAI gpt-4o-mini-tts');
  });

  it('skips a provider with no key, and keeps the order asked for', () => {
    expect(llmOrder({ GOOGLE_API_KEY: 'g', OPENAI_API_KEY: 'o' })).toEqual(['google', 'openai']);
    expect(llmOrder({ GOOGLE_API_KEY: 'g', OPENAI_API_KEY: 'o', LLM_ORDER: 'openai,google' })).toEqual(['openai', 'google']);
    expect(llmOrder({ OPENAI_API_KEY: 'o', LLM_ORDER: 'nonsense, openai' })).toEqual(['openai']);
  });

  it('a role with no provider left names the key it needs, instead of failing on the first call', () => {
    const none = { MODELS: 'direct' };
    expect(() => makeSTT({ language: 'es' }, none)).toThrow(ModelsUnavailable);
    expect(() => makeSTT({ language: 'es' }, none)).toThrow(/DEEPGRAM_API_KEY/);
    expect(() => makeLLM({}, none)).toThrow(/GOOGLE_API_KEY, CEREBRAS_API_KEY or OPENAI_API_KEY/);
    expect(() => makeTTS({ language: 'es', voice: 'Diego' }, none)).toThrow(/INWORLD_API_KEY or OPENAI_API_KEY/);
  });

  it('voices fall back to OpenAI when Inworld has no key', () => {
    expect(describeModels({ MODELS: 'direct', DEEPGRAM_API_KEY: 'd', OPENAI_API_KEY: 'o' })).toBe('direct: Deepgram Nova-3, GPT-5.4 mini (OpenAI), OpenAI gpt-4o-mini-tts');
  });
});
