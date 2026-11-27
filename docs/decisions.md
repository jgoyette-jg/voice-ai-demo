# Decisions

## 1. One room per call, separated by track permissions

LiveKit's SIP bridge subscribes to every audio track in its room and mixes them into the phone leg, so
a phone customer cannot choose what to hear. The customer, interpreter, operator and any supervisor
share one room, and each publisher says who may subscribe (`apps/interpreter/src/audience.ts`):

| Publisher | Track | Who may hear it |
|---|---|---|
| Interpreter | `to-customer` | the phone leg |
| Interpreter | `to-operator` | the operator |
| Operator | mic | the interpreter (and a supervisor) |
| Supervisor | mic | nobody (listen), the operator (whisper), everyone (barge) |
| Phone leg | caller's voice | everyone; a SIP participant cannot restrict its track |

**Why one room** (decided 2026-11-26; this started as two rooms bridged by the interpreter): listen,
whisper and barge are one permission change each with no rejoin; one call is one LiveKit session, one
mixed recording and one room lifetime; half the WebRTC connections. Measured cost of two rooms is
small in money but adds failure states (one room without the other) and per-call stitching.

**What we gave up:** with two rooms the server enforced the separation through tokens. Now the default
is allow, and each publisher must deny before it publishes. Guards:
- `Audience.lock` denies everyone before anything is published, and grants by track *name*, re-sent on
  publish, republish and reconnect, so a stale track id fails closed (silence), never open.
- Listener tokens get no publish right; the API grants it only for whisper or barge (not built yet).
- A reconciler removes unexpected publishers (not built yet).
- `rtc-node` 1.2.3 has no public method for this request. `audience.ts` sends it through the
  native client, the project's only private API. `rtc-node` is pinned, and `pnpm spike:one-room` must
  pass before upgrading it.

**Evidence**, all on LiveKit Cloud:

| Test | Result |
|---|---|
| Python, 4 tracks, 3 unauthorised listeners, 20 full reconnects | 0 of 240 unauthorised subscriptions; control without permissions 36 of 36 |
| `pnpm spike:one-room`, real phone leg, listen/whisper/barge and full reconnects of all three publishers | 25 of 25 checks pass |
| Worker, simulated caller, deliberate unpermitted tone (control) | caught at full level for exactly its 3 s |
| Worker, two recorded loopback calls through Twilio, operator full reconnect and interpreter resume | operator tone sustained for 200 ms at most -64 dB below the interpreter |

A customer still hears the interpreter stop for 4.4 to 4.5 s while the interpreter resumes; see
"Reconnects and hangups". `spikes/twoRoomTone.ts` is the original two-room proof, kept for the record.

## 2. Call state is a projection, guarded by compare-and-set

`packages/domain/src/states.ts` is a pure reducer and the only place transitions exist. The store
re-runs it after losing a version race, so domain rules pick the winner. `ended` is absorbing.

**Found by testing:** deduplicating *rejected* events by id made a `bridge_ready` that arrived early
unrecoverable, because its redelivery was dropped as a duplicate and the call stuck in `bridging`.
Only accepted events now count as duplicates. This relies on producers redelivering.

## 3. The accuracy guard compares normalized meaning, not text

"dos tabletas" equals "2 tablets"; 15 and 50 differ. It compares a transcript with its translation,
so **it cannot catch a speech recognition error**. It covers English and Spanish only, and drug names
only from the glossary.

**Found by testing:** bare Spanish "mil" (1000) was read as no number at all.

## Reconnects and hangups

Found by rehearsing the real worker, not by the bare-room spike:

- During our own full reconnect the SDK emits `participantDisconnected` for everyone else (measured on
  Cloud: 2 ms, back at 91 ms, `reconnected` at 237 ms). Treating that as a hangup ends a live call, so
  `onHangup` only trusts absence while connected and re-checks after `reconnected`.
- A forced **full** reconnect of the job's own connection ends the job: the parent worker
  receives a shutdown request about 35 ms in. Most likely LiveKit terminates a job when its agent
  participant leaves; the sender was not traced. A **resume** recovers, with the gaps measured below.
- **Open:** after a full reconnect of the interpreter's own connection, both directions go silent until
  a new interpreter is dispatched. The reconciler must do that. Not built yet.
- **Lost subscription** (found after moving to one room, but it happens with or without permissions):
  when the interpreter resumes 1 to 3 s after the operator republished its mic, the interpreter's
  subscription is dropped and never restored, though the publication stays listed, and
  `setSubscribed(true)` does nothing. The interpreter was deaf for the rest of the call.
  `keepSubscribed` in `bridge.ts` turns the subscription off and on again after a grace tick.
  `spikes/lostSubscription.ts` reproduces it (4 of 4 deaf without the fix, 4 of 4 recovered with it).
  The two-room tests never forced both events on one connection, so they could not have caught it.
- The phone test harness had the false-hangup bug too, ended the call at 6.4 s and still printed PASS.
  It now uses `onHangup` and fails a test call that ends before its planned length.
- A peak-level check passed while audio was dead for 22 s. The call test now also requires audio at the end.

## What a caller actually receives

On the first phone test the caller heard "a few lower sounds", which a once-a-second level check at
LiveKit had missed. So we dial our own number from a second room and record both what LiveKit sends
toward the phone and what comes back through SIP. Levels are relative to the 2000 Hz interpreter tone,
on the received recording, one call each:

| Call | 1000 Hz (operator) held for 200 ms | Gaps in the interpreter's tone |
|---|---|---|
| Deliberate leak (control) | 0 dB, caught | none |
| No reconnects | -68 dB or lower | none; one 3 dB dip at the start |
| Spaced reconnects | -64 dB or lower | 0.1 to 0.6 s at each forced reconnect |

- No operator tone crossed, including during the gaps. Gap edges make a brief broadband click.
- The earlier "no silent second" result was an artifact of one-second sampling.
- **Unexplained:** one 0.2 s gap and one 0.1 s dip in the spaced call with no forced event near them.
  Both are on the sent recording, so they start before the SIP bridge.
- **Not covered:** a mobile network, its voice codec, and a handset.
- **Reported, not reproduced:** the caller heard the tone come back slightly lower in pitch. Every resume
  measured on the received recordings came back within 0.1 Hz of 2000 Hz (`spikes/pitch.ts`, checked
  against a tone that really shifts). Re-encoding one recording with AMR-NB, AMR-WB and GSM showed no
  shift after the resumes it could measure. The operator's tone is an octave lower, so a slight drop is
  not that. What the handset played was never recorded.

## 4. Observability: OpenTelemetry, added on Day 4

Decided 2026-11-26. The interpreter does not use `AgentSession`: when speech overlaps a translation
still playing, it either cuts the translation off or drops the new utterance ("skipping user input,
current speech generation cannot be interrupted"). So it gets no Agent Insights, but the SDK's LLM and
TTS classes emit spans without a session (checked with a local exporter). Plan:
- An OTel Collector in front of a local Grafana stack, so the backend can change.
- `telemetry.setTracerProvider` with `allowPii: false`: by default the exported span carried the full
  prompt and translation.
- One `call.id` on every span, passed from the API through dispatch metadata; one trace per
  utterance, since spans export only when they end.
- Our own histograms for stage latency, end-to-end delay, backlog, guard holds and reconnect gaps.
- Postgres stays the audit record; traces may be sampled.

## 5. Control plane: one owner for recovery, fencing for everything else

- **The API is the only thing that dispatches interpreters and deletes rooms.** The SIP dispatch rule
  sends the intake; a claim sends an interpreter. Dispatches set `JRP_NEVER`: LiveKit's default
  restarts a failed job, which would race our own replacement and could put two interpreters on a call.
- **The reconciler is a pure function** (`apps/api/src/reconcile.ts`) of the call and what was observed:
  room, caller, operator and the interpreter's heartbeat. It never acts on a failed observation, and
  after an API restart it waits before reading missing heartbeats as death. Event ids are deterministic,
  so two passes cannot both act.
- **Fencing:** every worker heartbeats, and the reply says whether it is still wanted. A replaced or
  stale interpreter leaves on its next beat, and its late `bridge_ready` is refused by the state machine.
- **One clock:** call times are stamped by the API from the same clock the reconciler judges them by.
  The first version used the database's `now()`, and Docker-versus-host skew decided test outcomes.
- **Placeholder intake** (until Day 3): answers, registers the call, plays a quiet hold beep to the
  caller only, offers the call with a fixed brief, reports hangups, and leaves once the call is live.
  **Open:** if a call returns to the queue after the intake left, the caller hears silence.
- **Operator routes have no authentication.** Single machine, synthetic data.

Measured by `spikes/desk.ts` (simulated caller, LiveKit Cloud, one run): offered 1.1 s after the call
arrives; two simultaneous claims give 200 and 409 with one interpreter dispatched; interpreter process
killed, then marked lost at 4.7 s, replacement live at 6.5 s, caller hears it at 6.7 s, no operator
audio leaked; operator disconnected, call back in the queue after the 15 s grace, interpreter left.

**Found on the first real call through the desk:** the phone rang out unanswered. A sleep on this
laptop stalled the intake worker for over 15 s. Its pre-started job processes (4 by default) then exit
as "orphaned", but stay in the worker's queue; each new call is handed to a dead one and fails with
`ERR_IPC_CHANNEL_CLOSED`, while the worker stays registered and reports itself healthy.
Reproduced by freezing the worker for 25 s: all 4 exited, and the next call was answered only after
39.5 s, once retries had used up the dead processes.
- **Corrected:** the first fix, `numIdleProcesses: 0`, never took effect: the SDK reads the option with
  `||`, so 0 means the default. The 2.9 to 3.7 s answer time reported for it was ordinary variation.
  A later guess that the shared inference process was the cause was also wrong: killing only that
  process changed nothing.
- **Fix:** workers run under `scripts/supervise.ts`, which restarts a worker when it logs
  `ERR_IPC_CHANNEL_CLOSED` or exits. Same 25 s freeze with the supervisor: answered at 11.7 s, against 39.5 s.
- **Backstop:** the API also finds call rooms with a caller, no agent and no call record, and sends the
  intake again (`unanswered` in `reconcile.ts`). Measured with the dispatch deliberately skipped:
  offered at 8.3 s.

## 6. Intake: tools through a registry, phases, and a brief that keeps growing

Built on `packages/tools` (design in `docs/tools.md`). Models per `docs/models.md`, each with a fallback;
turn detection by LiveKit's audio turn detector; session recording off.

- **Phases:** `intake` offers set_language, request_person, schedule_callback, end_call. Once a person is
  asked for, `waiting` drops request_person and adds add_details.
- **Code owns the facts the model only proposes:** the brief's language is the one code settled on;
  every event goes through the API's state machine; a refusal or an outage is a tool failure the model
  is told about. The test that matters most: when the request fails, the agent does not say anyone is
  coming.
- **Found in a simulated voice call, missed by every text test:** a caller says "I need a nurse.", pauses,
  then gives the dose. The agent rightly handed off at the pause; in `waiting`, request_person was gone, the
  model called it anyway to pass the details on, the SDK answered "Unknown function", and the model told the
  caller the connection had failed, which was false. Fix: `add_details` (event `details_added`), so the
  operator's brief grows while the caller waits. Lesson: scoping tools by phase must leave a tool for
  everything the caller can still reasonably do in that phase.
- Also found that way: an English voice cannot say "Para español" (heard as "Para Esponyol"); the greeting is
  now pre-rendered with a Spanish voice for that phrase. And a 400 from the API was reported as "could not
  be reached"; refusals and outages are now told apart.
- **A call back in the queue with nobody on it** (intake gone, operator released) gets a resumed intake
  from the reconciler, which apologizes for the wait.
- Every tool call is audited in `tool_calls` (tool, argument names, outcome, duration), never argument values.

Measured with `eval/sim/conversation.ts` (synthetic Spanish caller, LiveKit Cloud, 3 runs, all checks pass):
second-turn latency, end of caller speech to first agent audio, 478 to 623 ms; first-turn figures overlap the
caller's own pause and are not a latency. Interpreter live about 0.2 s after a claim; the intake leaves 3.8 to
4.5 s after it, once the bridging line has played. Agent tests (`pnpm test:agent`, real model): 8 of 8.

## 7. Interpretation: a cascade per direction, committed by sentence

`apps/interpreter/src/cascade.ts`, one instance per direction, replacing the passthrough.
- **Speech-to-text** (Nova-3; the caller's leg in the brief's language, or `multi` to detect it when nobody knows
  it yet), **commit** a sentence on end punctuation, or 700 ms after a final transcript without it,
  **translate** with the LLM (glossary and the last eight lines of the conversation as context; told never to
  answer, add or explain), **speak** with the listener's voice, streaming tokens into text-to-speech.
- **Consecutive, never dropping:** a sentence that finishes while another is playing is translated at once and
  plays after it. Its wait shows as `queue`.
- **An English caller** gets plain passthrough. A sentence already in the listener's language is re-spoken, not
  dropped, so a language detected late never leaves anyone in silence.
- **Captions** go to the operator only (data packets addressed to `operator`): live interim text, each sentence,
  and its translation.
- **Timings per sentence** (`stt`, `commit`, `llm`, `tts`, `queue`, `total`, each from the end of speech) go to
  `stage_metrics` and to an OpenTelemetry histogram; each sentence is a trace with the SDK's LLM and TTS spans
  inside. `allowPii: false`: 16 exported traces scanned, no conversation text in any.

Measured with `eval/sim/interpret.ts` (synthetic Spanish caller and English operator, LiveKit Cloud, one run, all
checks pass, doses and frequencies intact both ways). Per sentence, end of speech to the listener's first
translated audio: **394 and 441 ms** for sentences that ended with punctuation (stt about 150, llm 145 to 220,
tts about 90). Where it is slower, and why:
- `commit`: 709 to 711 ms twice, waiting for punctuation that never came. Shortening it splits sentences
  further and translates fragments ("I take metformin" / "five hundred mg twice a day"), which risks meaning,
  for example a negation in one fragment. A trade-off to settle with the Day 5 accuracy eval, not by guessing.
- `queue`: up to 2.8 s behind earlier sentences. That is consecutive interpreting working as intended.
- **Unexplained:** one `stt` of 1552 ms on the operator's long sentence.

## 8. Accuracy: a guard on doses, Krisp on the phone leg, numbers said in words

**The guard** (`apps/interpreter/src/translate.ts`). A sentence with a number, unit or medication name is
translated whole, its numbers, units and drugs extracted from both sides and compared, and only then spoken.
A mismatch gets one retry with the difference named; a second mismatch is **not spoken**, and the operator's
screen says what differed and asks for a repeat or a read-back. Negation is advisory only (languages negate
differently). Sentences without critical details stream as before, then are checked for invented numbers.
- Seeded errors (changed, dropped and invented doses, swapped drug, changed unit and count): none voiced
  (`apps/interpreter/test/guard.test.ts`).
- Cost: about **+300 ms** on guarded sentences only (693 ms end of speech to audio, against 366 to 407 ms
  streamed, in the same simulated call).
- **Limit:** it compares the transcript with the translation, so it cannot see a speech-to-text error. That
  is what Krisp and keyterms are for, below.

**The eval** (`pnpm eval:interp`, 24 clinic sentences, two voices per language, through the 8 kHz mu-law
phone codec, clean and with pink noise plus a second voice, played into a real room, transcribed with and
without Krisp, each transcript translated guarded and unguarded). Scored against the script, not the
transcript, so a misheard dose still counts.

| Run | Condition | Heard right | Spoken right | Refused | Spoken wrong | Unguarded wrong |
|---|---|---|---|---|---|---|
| first (`interp-…01-32`) | clean, no Krisp | 24/24 | 23 | 1 | 0 | 2 |
| | noisy, no Krisp | 23/24 | 22 | 1 | **1** | 3 |
| | noisy, Krisp | 24/24 | 22 | 2 | 0 | 3 |
| after fixes (`interp-…01-46`) | clean, either | 24/24 | 24 | 0 | 0 | 0 |
| | noisy, no Krisp | 23/24 | 23 | 0 | **1** | 1 |
| | **noisy, Krisp** | **24/24** | **24** | 0 | 0 | 0 |

What the first run found, and what changed:
- **The model leaves numbers in English** inside Spanish: "una tableta de *five hundred milligrams*", "por
  encima de *tres hundred*" (300 became 3). The guard caught every one. A prompt rule measured on the stored
  transcripts (`pnpm eval:interp:prompts`, 70 translations each): current prompt 65/70 intact, **"say every
  number in the target language's words" 70/70**, "write numbers as digits" 68/70 (dropped a height's units).
  Adopted the words rule.
- **False refusals came from the extractor**, not the model: "March fourth" and "dos y media" (2:30) were not
  parsed. Ordinals now count next to a month only, Spanish clock time only when no unit follows ("dos tabletas
  y media" stays 2), with tests for the ambiguous cases ("first, take…", "wait a second").
- **The one error no check can catch, in both runs:** without Krisp, the background voice's "five" reached the
  transcript, and the translation faithfully carried it. With Krisp voice isolation (telephony model) it did
  not. **Krisp is now on the caller's leg** (`krisp.voiceIsolationTelephony()` as the `AudioStream` filter).
  Medication names are also prompted to speech-to-text as keyterms.
- Translating a sentence in two halves (what a shorter commit wait would do) kept details intact 4/4, same as
  whole. Too few to justify shortening the 700 ms wait; it needs negation-split cases first.

**LiveKit Inference limits, found by tripping one.** A parallel prompt experiment exceeded the Build plan's
**100 LLM requests per minute** (sliding 60 s; also 600k tokens/min). The SDK retries three times, emits an
`error` event and then **ends the stream empty, without throwing**. Consequences:
- The `FallbackAdapter` does switch models on it (822 ms to an answer while Gemma was refused), so live calls
  are covered. If every model fails, the guard reports "no translation came back" and the operator sees it,
  rather than the sentence silently vanishing (tests added).
- Evals that call one model directly must treat an empty result as an error; both now do.
- Accuracy evals run as `inferenceClass: 'low'`: Inference paces them past 75% of the limit and keeps the
  rest for live calls. The model latency benchmarks stay standard, since pacing would distort what they measure.
- The tighter limit for capacity is **5 concurrent STT and 5 TTS connections** on the Build plan. An
  interpreted call holds 2 STT streams, so the free plan fits about **2 simultaneous interpreted calls**. That
  is the Day 6 capacity number until a paid plan's limits are checked.

Open: the operator's first short phrase ("Please,") gets its final transcript about 1.55 s after it ends,
reproduced in two runs (1552 and 1560 ms); cause not established.
