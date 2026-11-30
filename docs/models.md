# Model choice

## Current setup (2026-11-29)

Models come from each provider directly (`MODELS=direct`; decisions.md, 16 and 17). One file builds them
all: `apps/interpreter/src/models.ts`. `MODELS=inference` switches everything back to LiveKit Inference.

| Role | Model | Fallback | Key |
|---|---|---|---|
| Speech-to-text | Deepgram Nova-3, keyterms, diarization on the caller's leg | none | `DEEPGRAM_API_KEY` |
| Translation and the intake | OpenAI GPT-5.4 mini, reasoning off | Gemma 4 31B on Google AI Studio (minimal thinking), then on Cerebras if a key is set | `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `CEREBRAS_API_KEY`; order in `LLM_ORDER` |
| Voices | Inworld TTS 2 Flash, Ashley (en) and Diego (es) | OpenAI gpt-4o-mini-tts | `INWORLD_API_KEY` |
| Answering-machine detection | OpenAI GPT-4.1 mini, a model LiveKit benchmarked for this | Gemini 3.1 Flash-Lite with only a Google key | as above |
| Turn detection (intake) | LiveKit's turn detector | its own local model past the free allowance | LiveKit |

Why this order, measured the same day:
- **Accuracy is the same as through Inference.** `pnpm eval:interp` (24 sentences, 4 conditions):
  24/24 heard and voiced intact with Krisp, the same one noisy failure without it on both paths.
- **GPT-5.4 mini first, not Gemma.** Gemma on Google is as accurate but slower: first token 893 ms
  median against 435 ms (12 translation requests each, alternated). Its Tier 1 limit, 16,000 input
  tokens a minute, is within reach of a single intake conversation. Through Inference the same model
  had measured 212 ms, so where a model is hosted matters as much as which model it is.
- **GPT-5.4 mini needed code guards Gemma did not.** On outbound calls it handed off as soon as a patient
  confirmed her name, and when a handoff failed it sometimes told the caller to ring back later. Both
  are now held by the tools themselves (decisions.md, 16).
- **Answering-machine detection gets its own classifier.** With the call's own LLM and an English-only
  prompt, 4 of 16 people were called uncertain and waited 19 s; with GPT-4.1 mini and Spanish examples,
  16 of 16 were called human in about a second (`pnpm eval:amd`; decisions.md, 17).
- **A patch is needed for direct speech-to-text:** the Deepgram plugin dropped the speaker of every
  word, which the another-voice hint needs (`patches/`).

Still through LiveKit either way: rooms, SIP, Krisp noise isolation (100 minutes a month on the free
plan) and the turn detector.

## The original benchmark (LiveKit Inference, 2026-11-26)

Chosen 2026-11-26 by measuring every LiveKit Inference candidate from this laptop, not from published
figures. Raw results, inputs and settings are in `eval/results/`; rerun with `eval/models/*.ts` (these
need `MODELS=inference`).

| Stage | Choice | Fallback | Why |
|---|---|---|---|
| Speech-to-text | `deepgram/nova-3`, `language: 'multi'` | `deepgram/flux-general-multi` | fastest final transcript (252 ms median), no errors, detects English vs Spanish on its own |
| LLM | `google/gemma-4-31b-it` | `openai/gpt-5.4-mini`, `reasoning_effort: 'none'` | fastest first token (212 ms) and passed all 24 tool tests |
| Text-to-speech | `inworld/inworld-tts-2-flash`, voices Ashley (en) and Diego (es) | `assemblyai/assemblyai-tts-1` | fastest first audio (166 ms es, 179 ms en) |

Voice quality was not scored; samples of each voice, including the phone-codec version a caller hears,
are made by `eval/models/samples.ts` into `eval/audio/samples/`. ElevenLabs is not in LiveKit Inference
and would need its own account through the plugin; not pursued.

### How it was measured

- **Speech-to-text:** 8 synthetic clinic phrases (4 English, 4 Spanish, two voices from two providers
  per language), passed through G.711 mu-law at 8 kHz as Twilio delivers them, streamed in real time.
  Latency is from the last spoken sample to the final transcript. Accuracy is word error rate and
  whether numbers, units and drug names survive (the domain's `extract`/`compare`).
- **LLM:** time to the first token of a reply or tool call, 3 warm runs per case after a cold one;
  then a five-tool test (right tool, arguments, no tool when none applies, language switch then handoff
  with the dose, and no invented result after a failed lookup), run as the agent does: tool results go
  back to the model, up to 3 steps.
- **Text-to-speech:** time to first audio for a two-sentence reply, 3 warm runs after a cold one.

### Results

| Speech-to-text | Final, median | Final, worst | Word errors | Entities intact | Language right |
|---|---|---|---|---|---|
| deepgram/nova-3 (multi) | 252 ms | 396 ms | 0% | 8/8 | 8/8 |
| deepgram/flux-general-multi | 434 ms | 1339 ms | 0% | 8/8 | 8/8 |
| cartesia/ink-whisper (language given) | 337 ms | 473 ms | 15% | 6/8 | given |
| assemblyai/universal-streaming-multilingual | 347 ms | 459 ms | 9% | 6/8 | 6/8 |
| meta/muse-voice-transcribe-1.0 (given) | 391 ms | 954 ms | 0% | 7/8 | given |
| assemblyai/assemblyai-stt-3-7-realtime-agent (given) | 389 ms | 539 ms | 18% | 6/8 | given |
| speechmatics/oak-1 (multi) | 459 ms | 1148 ms | 15% | 5/8 | 8/8 |
| google/gemini-3.5-transcribe-live | 1498 ms | 1564 ms | 18% | 6/8 | 4/8 |
| openai/gpt-live-transcribe | no final transcript within 5 s | | | | |

| LLM | First token, median | Tool tests | Notes |
|---|---|---|---|
| google/gemma-4-31b-it | 212 ms | 24/24 | |
| deepseek-ai/deepseek-v4.1-flash | 187 ms | 22/24 | twice skipped the callback tool |
| openai/gpt-4.1-mini | 405 ms | 24/24 | deprecated, retires January 2027 |
| google/gemini-3.5-flash-lite | 432 ms | 24/24 | |
| openai/gpt-5.4-mini | 488 ms | 24/24 | |
| openai/gpt-5.6-luna | 607 ms | 24/24 | |
| openai/gpt-6-luna | 921 ms | not run | called a tool instead of replying |
| openai/gpt-4.1-nano | 443 ms | not run | answered a Spanish caller in English; skipped the handoff |
| google/gemini-3.8-flash, meta/muse-spark-1.3 | 2.4 s, 3.2 s | not run | too slow even with reasoning off |

| Text-to-speech | First audio, warm median (en / es) |
|---|---|
| inworld/inworld-tts-2-flash | 179 / 166 ms |
| rime/mistv3 (en only) | 165 ms |
| assemblyai/assemblyai-tts-1 | 191 / 188 ms |
| inworld/inworld-tts-2 | 216 / 218 ms |
| deepgram/aura-2 (en only) | 216 ms |
| gradium/default | 262 / 276 ms |
| cartesia/sonic-3.6 | 437 / 428 ms |
| google/gemini-3.8-flash-lite-tts | 543 / 557 ms |
| fishaudio/s2.1-pro | 631 / 607 ms |

### Limits
- One laptop, one network, one evening; latency moves with region and load.
- Synthetic voices, not people, and no background noise yet (Day 5 adds noise).
- 8 phrases and 4 runs per tool case: enough to choose with, not to claim a rate.
- Turning reasoning off matters: the newer OpenAI and Gemini models were several times slower with
  their defaults.
