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
- The reconciler removes unexpected publishers (built 2026-12-02, `strangers` in `apps/api/src/reconcile.ts`):
  anyone publishing who is not the phone leg, one of our agents or `operator` is removed by the server
  on the next pass, about 1 s.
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
- After a full reconnect of the interpreter's own connection, both directions go silent until a new
  interpreter joins. The reconciler already replaced it after 5 s without heartbeats, as for a crash.
  Since 2026-12-02 the ending job reports itself `bridge_lost` on the way out, and the API sends the next
  attempt at once (same event id as the reconciler's, so never twice). Not yet measured live.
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

**Wiring it up correctly (Day 7).** Three things were wrong until checked against real traffic:
- The SDK opens each job's root span (`job_entrypoint`) before the entry function runs, so a provider
  set up in the entry left every agent span pointing at a parent that was never exported. Telemetry is
  now set up in `prewarm`, once per process, and flushed (never shut down) at the end of a job: the SDK's
  own last spans end after the job's shutdown callbacks, and it flushes the provider itself.
- The interpreter's LLM and voice requests were separate traces; each sentence's work now runs inside
  its span's context, so a sentence is one trace with its requests nested. A whole call is not one
  trace: the intake's is (about 90 spans), the interpreter's would be thousands, so sentences are joined
  to their call by a `call.id` attribute on every span.
- Each call runs in its own process, and every process reported identical metric labels, so Prometheus
  saw one series whose counts jumped between processes (the guard panel read 0). Each process now has
  its own `service.instance.id`, and the dashboard sums each series' highest value over the range. Its
  totals matched the interpreter's log exactly (4 guard decisions, 11 sentences).

The dashboard (`infra/grafana/desk.json`) is provisioned by `compose.yaml`, so it survives the
container being recreated: http://127.0.0.1:3000/d/call-desk.

**Updated 2026-11-30: one call in one place.** Each interpreted sentence had in fact become a trace of
its own: the sentence loop runs from LiveKit room callbacks, which do not carry the job's trace context.
The job's context is now captured when the job starts and every sentence span is its child, so one
interpreter is one trace (checked: 6 sentences under `job_entrypoint`, each with its LLM and voice
requests). Worker processes are reused across calls and the call id on spans was never cleared, so
work between calls (a greeting rendered for a newly published pack) was filed under the previous call;
it is cleared when a call ends. The dashboard has a Call id box and a "One call: every trace" panel
(`{ span.call.id = "<id>" }`), and History's call record links to it with the id filled in. Traces
missing their root were jobs killed by desk restarts during testing: a killed process cannot send a span
it never ended.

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
- **Sooner (2026-12-02):** the supervisor no longer waits for a call to hit a dead process. It restarts
  the worker the moment a job process logs "job process orphaned", or when its own 1 s tick sees a gap
  over 15 s (the machine slept). Same 25 s freeze: restarted before any call; the next call was
  answered 4.5 s after dialing, against 11.7 s. The intake now logs every registration, as the
  interpreter does, so a reconnect after a sleep shows in the log.
- **Backstop:** the API also finds call rooms with a caller, no agent and no call record, and sends the
  intake again (`unanswered` in `reconcile.ts`). Measured with the dispatch deliberately skipped:
  offered at 8.3 s.

## 6. Intake: tools through a registry, phases, and a brief that keeps growing

Built on `packages/tools` (design in `docs/tools.md`). Models per `docs/models.md`, each with a fallback;
turn detection by LiveKit's audio turn detector; session recording off.

- **Phases:** `intake` offers request_person, schedule_callback, end_call. Once a person is asked for,
  `waiting` drops request_person and adds add_details. (Until 2026-12-02 both also had set_language; the
  language is now decided in code before each reply, `apps/intake/src/language.ts`.)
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
  whole. Too few to justify shortening the 700 ms wait; it needs negation-split cases first (since done:
  `eval/interp/negationSplit.ts`, docs/prd.md L2).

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

## 9. Outbound: a gate, one dial per attempt, and answering-machine detection

**Queue and gate.** Jobs live in Postgres (`outbound_jobs`); the API leader takes due ones with
`FOR UPDATE SKIP LOCKED`, so instances never take the same job or wait on each other's rows. Each goes
through a pure gate (`packages/domain/src/gate.ts`, no clock or I/O): the allowlist first (this
deployment may only ever ring numbers we own), then do-not-call and consent (final refusals), then the
calling window, 8:00 to 21:00 in the callee's local time (a deferral to the next opening). A state that
spans two zones must be open in both, since we cannot tell which one the person is in; a few states end
earlier than 21:00. An unknown time zone is a refusal, not a guess. Not legal advice; a real deployment
takes these rules from a compliance source.

**One dial per attempt.** The API creates the call and dispatches an intake with only `{callId,
outbound}`; the intake claims the dial with a compare-and-set and gets the number back. A duplicate
intake for the same attempt is refused and leaves without ringing anyone or saying a word. The number
never enters LiveKit job metadata, room names, or participant attributes (`hidePhoneNumber`). The
worker checks the allowlist again before dialing.

**Who answered.** The detector starts before the dial (the SDK's documented order), and while it listens
the session's automatic replies are paused (the SDK does this), so the agent never answers a greeting.
- A person: asked whether we are speaking with the patient, and told nothing about why we called until
  they confirm. If they never clearly confirm, the agent offers a callback and ends the call.
- Voicemail: a fixed message with the clinic's name and a request to call back. No name, no reason,
  nothing about health: anyone may hear a voicemail.
- A phone menu or an unavailable line: hang up. No answer, busy or a failed call: retried at 5, 30 and
  120 minutes, up to 3 attempts.

Measured (`eval/sim/outbound.ts`, the harness playing the callee on fictional 555-01xx numbers):
| Case | Result |
|---|---|
| A person says "¿Bueno?" | classified human 944 ms after they stopped; greeted 1.6 s after |
| Voicemail (13 s greeting, then a beep) | classified voicemail; the message started 1.0 s after the beep |
| A second intake for the same call | refused the dial, left; one greeting |
| Nobody answers | back in the queue for 5 minutes later |
| Do-not-call; a number off the allowlist | blocked; never dialed |

The real SIP path, on the only real number we may dial, our own: our outbound intake rang our Twilio
number and our own inbound receptionist answered. **The detector classified the receptionist bot as
human** (from 6 s of greeting), and the two AIs talked until a safety timer hung up. The identity rule held:
the outbound agent never said why it called. Hence a 20-minute cap on every call (`maxCallDuration`) and
the rule to end when identity is never confirmed.

**The SDK we use is older than its docs.** The docs describe `AMD.start()`, `AMDCompletedEvent` and
built-in voicemail stages; 1.10.1 has `execute()` and a prediction event. Two behaviors of 1.10.1 that
matter: it waits only 5 s for the callee's audio track, then settles "participant missing"; and for a
SIP callee it waits for the `sip.callStatus` attribute to become `active`. A real SIP leg does both at
dial time; the simulated callee now does too.

**Updated 2026-11-29.** Detection was measured and reworked in decision 17 (a person waited 19 s in a
quarter of trials; now about 1.4 s, 16 of 16). On outbound calls the AI cannot hand off until the
patient has answered (decision 16).

## 10. Draining, handover, admission and fencing, measured

**Drain without SIGTERM.** On Windows a SIGTERM from another process kills outright, so a drain is an
API command (`POST /internal/workers/:id/drain`, `scripts/drain.ts`); on Linux the worker's own SIGTERM
handler sends it. The worker learns of it within a second, calls the SDK's `drain()` (which tells
LiveKit at once that it is full), refuses every new job outright, and lets its calls hand over.

**Make before break.** On the active interpreter's next heartbeat from a draining worker, the API
records a pending attempt and dispatches a standby. The standby joins with its tracks published and
every permission denied, and opens no speech-to-text (there is a limit of 5 connections). Once it is
beating, the active interpreter waits for a pause (nothing uncommitted, queued or playing, 700 ms of
quiet, at most 8 s), posts its last lines of conversation, completes the handover and leaves. The
standby sees it is active on its next beat (every 250 ms), loads the context, opens permissions and
starts listening. Attempt numbers only ever increase (`lastAttempt`), so a late standby from a
cancelled handover can never be mistaken for the current one.

**Fencing by eviction.** The reconciler removes, through LiveKit's RoomService, any interpreter in the
room whose attempt is neither active nor pending, after a 2 s grace. The server enforces it even on a
hung process. Unit-tested; in the live runs the old interpreter always left on its own, so eviction was
not exercised live.

Measured (`eval/sim/handover.ts`: a Spanish caller and an English operator alternating six lines across
two workers; the drain lands while the caller is mid-sentence; then the new interpreter's process is
killed):
- Every line heard translated **exactly once** (none lost, none doubled), including the one the drain
  interrupted: the outgoing interpreter waited 0 to 6.3 s for the pause, so it finished it. Captions
  continued from the new interpreter, which started with 8 lines of context.
- Crash, from the kill: degraded at 6.2 to 7.0 s (the 5 s heartbeat limit dominates), replacement live
  at **8.0 to 8.2 s** in three runs, and at 15.5 s once. In the slow one the job process was pre-started
  and ready 0.7 s after its job began, so the extra 7 s was LiveKit assigning the job; not explained.
  The operator still hears the caller's own voice meanwhile.

The harness found three real bugs, each now fixed:
1. The API dispatched the standby before the draining worker had polled its flag, so that worker accepted
   it. Fix: the worker asks the API at each job request.
2. Just after a handover, the new interpreter's last beat was still filed as a standby's; a reconciler pass
   in that window (under 250 ms) declared a healthy interpreter lost. Fix and regression test.
3. A standby refused by the draining worker was not re-offered by LiveKit within the 20 s join limit; the
   cancel-and-retry path healed the call on attempt 3. Fix: the SDK drain (immediate "full") plus 3 s
   before a drain starts handing over.

**Admission.** Load is normalized so 1.0 is full by either limit: CPU at 70% of the machine, or job
slots. Per interpreted call, steady state after the first 15 s: **about 38% of one core with Krisp,
27% without**; the first 15 s, which include model loading, about 50%. Event-loop delay p99 37 to 49 ms.
A pre-started job is ready to interpret about 0.5 s after it begins. At 38%, a 4-vCPU pod is CPU-full at
about 7 calls; the default is 4 slots for headroom. On this 32-core laptop CPU is not the limit at all:
the Inference plan's 5 speech-to-text connections are (2 interpreted calls; with providers called
directly since decision 16, that limit no longer applies). LiveKit Cloud agent hosting
replaces a custom load function with its CPU default (confirmed in the SDK's code), so this applies
self-hosted.

What looked like a cold-start failure (first calls on a fresh worker failing) was the harness: the
interpreter starts on a clause before the speaker finishes the sentence, and the harness looked for the
translation only after the end of speech. One real start-up issue remains open: a job sent to a worker
started 8 s earlier was declared lost before it began. A new worker should not be offered jobs until its
pre-started processes are loaded; the SDK registers it at once.

## 11. Diarization: measured, and not trusted for safety

The case: a family member on speakerphone with the patient, on one phone line. Speaker labels would let
captions show who said what, which matters when one of them corrects a dose. Measured with
`eval/interp/diarize.ts` (`diarizeScore.ts` scores by word order): a patient and a daughter taking turns,
the daughter correcting the dose ("son ochocientos cincuenta, no quinientos"), through the 8 kHz codec.

| Family member | Words heard (31) | Speakers separated by Nova-3 diarization |
|---|---|---|
| same volume, Krisp off or on | 31/31 | yes: every word labeled correctly |
| across the room (-8 dB), Krisp off or on | 31/31 | **no: everything labeled as one speaker** |
| across the room, through the interpreter (`eval/sim/speakerphone.ts`) | all lines | yes, in that run |

- **Krisp keeps a second person who takes turns.** It removed the Day 5 background voice because that
  one talked over the patient; isolation suppresses overlapping speech, not a second speaker in turn.
  Not tested: a family member talking over the patient, which Krisp would likely remove.
- **Diarization at a distance is inconsistent:** the same far recording was merged into one speaker in
  one run and separated in the other (through the interpreter, with Krisp and keyterms in the path). One
  run each, synthetic voices from two different TTS engines, which are easier to tell apart than two
  people in one family. When it merges, it does so silently: the correction would read as the patient's.
  Labels whose failures cannot be predicted are a hint, never evidence.
- It costs little: 0.03 to 0.1 s on final transcripts.

**Decision.** Interpret everything said on the line, whoever says it (professional interpreting
practice). Use speaker labels only as a hint: when they change, captions mark "another voice", and the
operator confirms who is speaking. Never infer "patient" or "family" from a label, and never use one for a
clinical decision: doses are confirmed by read-back with the patient. The operator also hears the
caller's original audio, ducked, and can tell voices apart better than the model. (Updated: that audio
is now optional and off by default, and plays at full volume whenever nothing is being translated;
decision 18.)

Built: `diarize: true` on the caller's leg only; voices numbered by first appearance (`Voices`, tested);
captions read "Caller · voice 2" once a second voice appears, with one banner: confirm who is speaking,
read doses back. Once there are two voices the translation prompt stops calling the speaker "the
patient"; with that, "Y también toma lisinopril" became "And **she** also takes lisinopril".

## 12. Speech-to-speech against the cascade: measured, and the cascade stays

`apps/interpreter/src/s2s.ts` puts OpenAI's `gpt-realtime-translate` behind the same leg interface as the
cascade (one WebSocket session per direction, 24 kHz PCM16 in 200 ms chunks), chosen per call. It is
simultaneous: it speaks while the speaker is still talking. It takes no prompt, so no glossary and no
register, and it produces no text before the audio, so the guard cannot hold anything back; the engine
compares numbers afterwards and flags a mismatch for read-back.

**Accuracy.** The same 24 sentences and the same phone-quality audio as decision 8
(`eval/interp/s2s.ts`), one fresh session per sentence. The automatic scorer was wrong in both
directions, so every output was reviewed by hand under one rule: a critical error is a dose, number, drug,
negation or instruction changed or lost. The cascade's outputs from decision 8 (guarded, no Krisp, to
match) were reviewed under the same rule.

| Condition | Cascade | Speech-to-speech |
|---|---|---|
| clean | 0/24 | 3/24, and 3/24 on a second run, on different sentences |
| noisy | 1/24 (speech-to-text heard the background voice's "five"; Krisp removes it) | 3/24 |
| noisy, with its own noise reduction | (not applicable) | 5/24 |

The speech-to-speech critical errors, by sentence:
- doses: 250 mg became 200 mg (en05); 15 mg became 17 mg (en11); 13 milligrams became "three grams" (es09).
- drugs: lisinopril became enalapril (en04, clean); lisinopril was lost (en04, noisy, twice).
- negation flipped: "No estoy tomando la warfarina" became "I'm taking the warfarin" (es07, noisy), and
  "Our son is taking warfarin" with its noise reduction.
- instructions lost: "Stop the metformin" lost "Stop" (en09); "Inject fifteen units" became "we were
  injecting" (en02); "once a day" dropped (es03).
- invented or changed: "Volume fifty:" before a dose (es03); a blood-sugar reading became "sugar in my
  coffee… 210 milliliters" (es10); 1 m 60 converted to "five foot three" (es12).

Across the two clean runs it made six different critical errors and none twice. A fixed test set cannot
find errors that move between runs; a check before speaking can. The cascade kept every negation and
instruction. Also: speech-to-speech addressed the patient as *tú* in the eval and *usted* in the live
calls; a clinic needs *usted*, and there is no prompt to ask for it.

What the automatic scorer got wrong: it passed the flipped negations and the lost "Stop" (it treats
negation as advisory and knows nothing of instructions), and it failed correct outputs where its
extractor cannot read "one-forty", takes "a la hora de dormir" for a unit, or reads 1.60 as 1.6. The
service's transcript also sometimes drops a space ("milligramsof"), hiding the unit from the extractor.
Results are in `eval/results/interp-s2s-*.json`; the review is this table.

**Latency.** Speech-to-speech, counting only audible audio: it starts speaking **0.84 s before the
speaker finishes** and finishes **2.0 s after** them (medians, clean). Through LiveKit
(`eval/sim/interpret.ts`, `SIM_ENGINE=s2s`), both runs passed every check and it started 1.2 to 3.0 s
before the speaker finished in 5 of 6 lines. The cascade speaks a complete sentence 0.4 to 0.5 s after
it ends, and often starts on its first clause before the speaker finishes; its end-of-translation time
was not measured.

**CPU** per call with speech-to-speech: 41 to 46% of one core (Krisp still on), against 38% for the
cascade. No local model work, but base64 framing and resampling cost as much.

**Decision.** The cascade stays the engine for clinical calls: its errors can be stopped before they are
spoken, and these measurements put speech-to-speech's at 3 to 5 in 24 sentences. Speech-to-speech is kept
behind the same interface for comparison and for low-stakes conversation, where its overlap with the
speaker and its 13 output languages are worth more than a check before speaking.

## 13. The clinic as a pack: step 1 of making the agents generic

Everything that made the agents a clinic now lives in one typed `DomainPack` (`packages/packs`): the
intake's instructions, waiting and bridging lines, the bilingual greeting, the outbound preamble,
opening and voicemail, the voices, the speech-to-text key terms, and how the translation prompt names
each side. The agents read `activePack()` (`DESK_PACK`, default `clinic`).

*Superseded by 14:* the pack in the repo was step 1 only. Packs now live in Postgres as versioned data;
`packages/packs/seed/` keeps version 1 of each, as a seed and an offline fallback, and `activePack()`
is gone.

No behavior changed, and that is checked rather than assumed: every clinic string was rendered through
the code before the move and saved (`apps/intake/test/fixtures/clinic-strings.json`); a test renders
them again through the pack and requires them byte for byte. The intake's real-model tests and the
conversation, interpretation and outbound simulations all pass unchanged.

Left for later steps, on purpose: the medication glossary is still defined in `@desk/domain` (the entity
extractor defaults to it everywhere; it moves with the validators, step 2), the `request_person` tool
description mentions the clinic (tools per pack), the brief schema, the eval sentences, and choosing a
pack per call from the dialed number.

**Updated 2026-11-30.** Every item left here is done: see decision 19.

## 14. Packs and tools are live data, cached, and pinned per call

Decision 13 moved the clinic into a pack, but a compiled-in pack still meant a deploy for every wording
change. Packs are now versioned JSON in Postgres (`pack_versions`, `packs`), validated before they are
written, and edited live from the operator screen's Packs tab (or the API). A publish is a new version;
a rollback points the pack at an older one; a version never changes once written.

**Caching, and when a change takes effect.**
- Each call is pinned, when it starts, to the active version of its pack, and keeps it to the end. An
  edit applies to the next call, never mid-call: instructions changing halfway through a conversation,
  or the brief changing shape under the operator, would be a bug. The pin is on the call record, so it
  is always known which wording a call heard.
- Workers cache versions for the life of the process (a version is immutable). The API announces every
  publish and rollback on Redis (`desk:packs`); workers fetch the new version at once, and the intake
  renders its greeting ahead, so the first call on a new version does not wait. If the API is
  unreachable, a worker keeps the version it has; if it never answered, it uses the built-in copy.

**Tools are pack data too.** A tool's description, JSON Schema parameters, phases, effect, timeout and
on/off switch are in the pack; JSON Schema becomes zod at runtime (`z.fromJSONSchema`), and the schema
the model sees was checked unchanged for every existing tool. What a tool does is a handler:
- *Built-in handlers* (set language, request a person, add details, schedule a callback, end the call)
  stay in code. Each declares what it needs; a pack whose schema does not supply it is refused at
  publish, so a live edit can change a tool's wording but cannot break its code.
- *Webhook tools* are new tools a pack defines: the agent POSTs the tool name, the model's arguments,
  the call and the pack version to an HTTPS endpoint and gives the JSON answer back to the model.
  Guardrails, because a pack is editable data and this is where data leaves the system: only hosts on
  `WEBHOOK_ALLOWED_HOSTS` (checked at publish and again on every call by the worker), HTTPS except
  localhost, no credentials in the URL, requests signed with HMAC-SHA256 over a timestamp and the body
  with a secret held in an environment variable the pack only names, redirects refused, answers capped
  at 16 KB and required to be a JSON object, a timeout, and the same audit (argument names only) as any
  tool. The model's arguments can carry what a caller said: each endpoint is a recipient of health
  information, a policy decision per pack that code cannot make.

**Verified.**
- Every clinic string and every tool schema rendered from the data pack matches what the compiled-in
  code produced, byte for byte (fixture test).
- Postgres tests: refusals (a built-in's needs, unknown handlers, hosts, plain http, credentials in a
  URL, bad placeholders), ten simultaneous publishes get ten versions, rollback, and a call's pin
  surviving a later publish. Cache tests: one fetch per version, announcements, rollback, stale while
  the API is down, the built-in copy only if it never answered. Webhook tests against a local server:
  the signature, six failure modes, two refusals that send nothing, a disabled tool not offered.
- Live (`eval/sim/livePacks.ts`): call A starts; a new version with a new greeting and a webhook tool is
  published mid-call; call B is pinned to it, hears the new greeting, asks "¿Tengo una cita el jueves?",
  the tool is called with a valid signature, and B hears "Tiene una cita el jueves a las diez de la
  mañana con el doctor Lee"; call A kept its version and never heard the new greeting.

**Found on the way.** The project's LiveKit Inference credits ran out during the regression runs
("MaxGatewayCredits", remaining 0): on the Build plan the allowance is a hard cap, every model request
is refused, and a live call goes silent. `pnpm preflight` now makes one tiny request and says so. The
interpretation and outbound simulations could not be rerun after it; the unit, real-model and live-pack
checks above ran before it.

## 15. Secrets are stored encrypted and retrieved by workers, not set in the environment

Decision 14 had a webhook tool name an environment variable for its secret, which made every new
webhook tool a deploy: not live at all. Secrets are now stored in Postgres, encrypted, and referenced by
name from packs.

- **Encryption.** AES-256-GCM with a fresh 96-bit nonce per write; the secret's name is the associated
  data, so a ciphertext copied onto another name fails to decrypt. The master key (`SECRETS_KEY`) is the
  only environment value, set once; its fingerprint is stored with each value, so the master key can be
  rotated. In production the master key comes from a key management service, and the database never
  sees it.
- **People can write, not read.** The Packs tab (and `/api/secrets`) sets, replaces and removes secrets
  and lists names, dates and use counts. No operator route returns a value.
- **Workers retrieve.** `/internal/secrets/:name` (internal token only) decrypts and records the
  retrieval with the call and worker. Workers keep a value in memory for five minutes; a rotation or
  deletion is announced on Redis (`desk:secrets`) and the cached value is dropped at once.
- **Packs name secrets.** A webhook tool says `secret: "claims-hook"` and `auth: "hmac"` (sign each
  request) or `"bearer"` (send it as a token, https only). Publishing is refused while a named secret
  does not exist.
- **Alternative not taken:** the API signing on the worker's behalf, so a secret never leaves it. Safer
  for HMAC, but it cannot serve services that want a bearer key, and it puts the API in every tool call.

Verified: 15 unit tests (sealing round trip, a tampered byte, a ciphertext moved to another name, a
different master key, no plaintext in the table, list without values, audited retrieval, rotation and
deletion announced); webhook tests on named secrets including bearer auth; and live against the running
API, Postgres and Redis (`eval/sim/secretsCheck.ts`, no model needed): refusal before the secret exists,
no value without the internal token, one audited retrieval then the worker cache, a rotation reaching the
worker through Redis with the next webhook signed with the new value, and a deletion stopping it at once.
The full call test (`pnpm eval:packs`) stores its secret through the API now, but needs model credits
to run again.

## 16. Models from each provider directly, behind one switch

**Context.** LiveKit Inference is a gateway: one key, one bill, one concurrency pool for every model. On
the free Build plan the monthly credit is a hard cap ($2.50), and running out silences every call
(the desk now says so on the call screen). The next plan (Ship, $50 a month) includes $5 of credit and
bills beyond it. Calling each provider with its own key costs about the same per minute and has no
monthly base.

**Decision.** `apps/interpreter/src/models.ts` is the one place that builds models. `MODELS=inference`
(the default) keeps the gateway; `MODELS=direct` uses Deepgram (speech-to-text), Gemma 4 31B on Google
AI Studio or Cerebras then GPT-5.4 mini on OpenAI (LLM, in `LLM_ORDER`), and Inworld then OpenAI
(voices). A provider without a key is skipped; a role with none left fails at start, naming the key.
The workers, the greeting, the eval harness and preflight all go through it.

**What going direct found.**
- The Deepgram plugin (1.10.1) asks Deepgram to diarize and then drops the speaker of every word, so
  the "another voice on the caller's line" hint would have gone silent with no error.
  `patches/@livekit__agents-plugin-deepgram@1.10.1.patch` keeps it (checked live: words carry `S0`).
- The answering-machine detector, left unset, picks `gemini-3.1-flash-lite` through LiveKit Inference
  whenever LiveKit credentials exist, which they always do. It now reuses the call's own LLM.
- Gemma 4 thinks before answering unless told not to; the Google model is set to minimal thinking.
- The credits alarm reads each provider's way of saying the account is out of money (OpenAI
  `insufficient_quota`, Google `RESOURCE_EXHAUSTED`, a 402), not only LiveKit's.

**Measured** (`pnpm eval:interp`, 24 recorded sentences, four conditions, `eval/results`): speech-to-text
is the same as through the gateway in every condition (24, 24, 23 and 24 heard intact; the noisy
sentence without Krisp fails the same way on both, a background talker). With GPT-5.4 mini translating,
one sentence was held that Gemma had voiced: a correct translation, "a la hora de acostarse" (at
bedtime), blocked because the guard counted "hora" as an hour. That was the guard's fault, not the
model's: it now ignores a short list of phrases where a time word is not a quantity ("a la hora de",
"a veces", "tal vez"...), while "twice a day" against "dos veces a la semana" still blocks.

**Trade-offs.** Four bills and four sets of rate limits instead of one; failing over between providers
(not models behind one gateway) survives a vendor outage, which the gateway could not. The free tiers
are not for real patients: Google's free tier may use the data, and the providers' agreements would
need review before any health data went near them.

**Which LLM first (measured the same day).** Gemma 4 31B on Google is as accurate on the dose eval
(24/24 with Krisp) but slower: first token 893 ms median against 435 ms for GPT-5.4 mini, about 460 ms
more on every translated sentence. And Google's Tier 1 limit for Gemma is 16,000 input tokens a minute,
which a single intake conversation can reach (each turn resends instructions, tools and history). So
`LLM_ORDER=openai,google`: GPT-5.4 mini first, Gemma as the fallback.

**What GPT-5.4 mini changed in the intake, and the fixes.**
- On an outbound call it handed off the moment the patient said "Sí, soy yo", writing a reason she never
  gave ("needs a callback about Thursday"). Rewording the pack did not stop it: it called
  `request_person` before saying a word, four runs out of four. Code owns it now: on an outbound call
  `request_person` refuses until the patient has spoken twice after the opening, and the refusal says
  what to do instead. Hiding the tool was tried first and was worse: the model told the patient
  "le paso con una enfermera" and hung up. In the voice test the gate refused GPT's attempt and the
  call went on as it should.
- When a handoff failed it sometimes told the caller to ring back later instead of offering the
  callback the clinic would make. The failure now says what to do next.
- The credits alarm separates a rate limit from an empty account. Google words a per-minute limit like
  a billing problem (RESOURCE_EXHAUSTED, "check your plan and billing"); counted as credits, it would
  have put a false "out of credits" band on the call screen during an ordinary burst.

Outbound agent tests now cover the clinic placing the call (`pnpm test:agent`, 11 tests: 11/11 twice on
GPT-5.4 mini), and the outbound voice test passes 15/15.

## 17. Answering-machine detection: a benchmarked classifier, Spanish examples, and a measured wait

**Context.** We use the SDK's detector (`voice.AMD`). It reports once two gates open: a verdict (a
short-greeting rule, or an LLM classifying the transcript) and a silence gate. One outbound test had a
person wait 19 s after "¿Bueno?".

**What was measured** (`pnpm eval:amd`: 16 people with 8 greetings, 3 machines, through the running
desk). The fast rule never fires for us: it needs the speech to end before any transcript arrives, and
the transcript always wins, so every verdict comes from the LLM. With the call's own LLM (GPT-5.4 mini,
not on LiveKit's list of models benchmarked for this) and the SDK's English-only prompt, 4 of 16 people
were called uncertain ("¿Diga?" twice, "¿Sí?", "Hola, buenas tardes") and waited out the 20 s timeout.

**Decision.** The detector gets its own small classifier from that benchmarked list (GPT-4.1 mini with
our OpenAI key; Gemini 3.1 Flash-Lite with Google's; the SDK default under Inference), and the SDK's
prompt with Spanish examples and one rule: a short greeting alone is a person, because a machine does
not stop after a word or two (`apps/intake/src/amdPrompt.ts`). Result: 16/16 people called human, the
verdict 0.9 to 1.3 s after they stop speaking, the person hearing the agent 1.4 to 2.2 s after; the
voicemail, full mailbox and phone menu all classified right.

**The harness was wrong too.** The simulated callee sent no audio between utterances; a phone line
always does, and end of speech is decided by hearing the silence after it. `eval/sim/callee.ts` now
sends low line noise continuously, for every outbound test.

**Then the opening.** Of the ~2 s a person waited, about half was the agent starting to speak after
the verdict: rendering the opening, and first waiting for the API to record "AI joined". The opening
and the voicemail message are known before anyone answers, so both are now rendered while the phone
rings, and the agent speaks before the event is recorded. A person now hears the agent 1.34 to 1.56 s
after they stop speaking (median 1.40 s, was 2.08 s), and the voicemail message starts 1.0 s after the
beep (was 1.2 s).

## 18. The operator screen: built around the live call, and true about what the operator hears

**Context.** The first screen was a queue, captions and a latency panel. The desk had grown history,
outbound jobs, packs, tools, secrets and operations with no screens, and the people using it are
operators mid-call, not engineers.

**How it was designed.** Five readers mapped every capability from the code (and which had no screen);
three directions were designed independently (operator first, operations console, guided product) and
scored by three judges (an operator mid-call, a clinical safety reviewer, the engineer building it).
Operator first won all three; the spec is `docs/ui-spec.json` and a 21-screen storyboard was drawn from
it. Rules that came out of the judging: sentences held back by the guard stay visible at every width
until read back or asked again, never behind a drawer; no single-key shortcut acknowledges one; hang-up
is hold-to-confirm; settings are locked while on a call; phone numbers show only their last 4 digits; a
secret is never shown after it is sent; copy claims only what the data shows ("Sent to interpreter",
not "Spoken", until the playback signal says so).

**What was built.** Hash routes with no router dependency; the call stays reachable from every page; one
folder per area; the API endpoints the screens needed (history with filters, call records, callbacks,
outbound job detail, config, publish conflicts, secret preconditions, the admin routes).
`?demo` runs every screen on synthetic data without the API. Tested in the browser against the real
desk: a two-operator claim race (1 ms apart, one winner), release and re-claim, hold-to-hang-up,
publish and rollback, secrets, a do-not-call job never dialed, drain; Lighthouse accessibility 95 to 100.

**True about what the operator hears.** Three times the screen said something the audio did not do:
- With the models out of credits it said "the caller hears you through the interpreter". Workers now
  report a credits or quota refusal (a rate limit, worded alike by Google, is not one), and the call
  screen says the caller cannot hear the operator.
- On a page change, focusing the heading scrolled that alarm under the sticky header; pages now open
  at the top with the alarm in view.
- The caller's own voice under the translation, at 30%, was found jarring, so it is optional and off by
  default. Turning it off exposed that it never changed when the interpreter was lost, though the
  screen said the operator was hearing the caller: it now plays at full volume whenever nothing is
  being translated (no interpreter, an English call passed through, or models refusing).

## 19. The agents are generic: everything domain-specific is pack data, and a pack is enabled by its eval

**Context.** After decision 13 the clinic's wording lived in a pack, but its world did not. Several
things were still hard-coded:
- the guard read six medication names and the units for doses from code;
- every pack had to be English staff with English and Spanish callers;
- the brief carried free text only;
- the calling window was one federal rule;
- the eval sentences were the clinic's;
- every call got the desk's one pack.

**The line drawn.** What is a fact about a *language* is code; what is a fact about a *line of business*
is data.
- Reading "veinticinco" or "1.250,50" is the language's: `packages/domain/src/languages.ts` has one
  entry per supported language (number words, ordinals, months, digit grouping, negation, idioms such as
  "a la hora de", which is not an hour, and time units). Adding a language means an entry there, a
  speech-to-text check and an eval, never a change elsewhere.
- Everything else is the pack's:
  - its staff and caller languages, with each per-language text required for exactly those;
  - what the guard holds a translation to: glossary terms named by a `termLabel` ("medication",
    "policy term"), units that may be phrases ("por ciento" is percent, not one hundred), and
    identifier patterns ("claim number");
  - the sentence telling the translation model what to keep exactly;
  - brief fields, each offered to the model as part of `request_person` and labelled in the brief;
  - a calling policy, by name (`us-federal`, `us-business-hours`), while the gate stays pure;
  - an eval set: sentences with a correct translation each.

**A pack takes calls only once its eval has passed.** There are two checks:
1. *At publish, without a model:* every reference translation must pass the pack's own guard. A
   reference the guard would hold back means the guard does not know the pack's world, for example a
   term known in one language only. (Removing a unit does not fail a reference: both sides go blind
   equally. That is a limit of checking with references; the model eval is what exercises it.)
2. *Before taking calls:* `pnpm eval:pack <id>` sends each sentence through `guardedTranslate` with the
   live models, the path a call uses. It records the run against the newest version. The pack can be
   enabled only if that run passed. Disabling a pack removes its number routes.
3. *Every later version too.* A pack has two pointers: the *active* version (the newest published, or
   rolled back to), which editors build on and the eval measures; and the *live* version
   (`enabled_version`), which new calls are pinned to. The live pointer only moves to a version whose
   latest eval passed: on publish, rollback or a recorded eval, whichever comes last. Until then calls
   keep the last approved version, and the desk shows the new one as "awaiting eval". A rollback to a
   version that passed before is live at once, which is what a rollback is for. (The built-in clinic
   v1 counts as approved: it was measured by `eval:interp` before eval runs were recorded.)

**Which pack a call gets.**
- *Inbound:* the intake passes the number dialed (`sip.trunkPhoneNumber`) to the API, which looks it up
  in `pack_routes`. The number is used for that and not stored with the call. Screens see routes by
  their last 4 digits.
- *Outbound:* a job names its pack. Its reason must be one of that pack's, and the gate applies that
  pack's policy, read in the same query that takes due jobs.
- *Otherwise:* `DESK_PACK`.
- The chosen version is pinned for the whole call, as before.

**Compatibility.** Versions published before these fields existed were all the clinic's, so a missing
field means "what the clinic did": its units, its keep-exactly sentence, English staff with English and
Spanish callers, its eval set. The editor opens such a version with those values filled in, so
publishing an edit keeps its behavior. The clinic's translation prompt is byte for byte what was
measured.

**The second pack proves it.** Bayview Demo Insurance (fictional; seeded from
`packages/packs/seed/claims.json`, then edited as data in Postgres like any pack) runs on the same
agents with no code of its own:
- policy terms in the glossary;
- dollars, percentages and miles as units;
- claim and policy numbers as identifiers that must come through exactly;
- a policy number and incident date in the brief;
- business-hours calling;
- 16 eval sentences.

Its first eval run found a real gap. The model kept "$1,250.50" as written inside a Spanish sentence;
Spanish digit grouping read it as NaN, and a correct amount was held. A number with both marks is now
read with the last mark as the decimal point. Rerun: 16 of 16. The clinic: 24 of 24.

**What is not done.**
- *Per-tenant isolation:* access per org is done (decision 21); separate model keys and dashboards
  per customer are not. Every pack shares one database, one set of model keys and one Grafana.
- *Only English and Spanish are supported languages.* Each pack chooses among them.
- *Patterns are checked on text.* A claim number read out digit by digit on a phone line has not been
  tested through speech-to-text.
- *Routes are tested by unit and API tests only.* No real phone number has been routed to the claims
  pack.

## 20. Billing: orgs, operator accounts, and a real-time usage ledger with item codes

**Context.** Each customer needs trackable billing:
- call time;
- each tool call, since each is an API call that costs something;
- seats.

Some usage must be tracked without being charged. Nothing billed before this; there was no customer
entity, and operators were free-typed names.

**Org.** An org is a customer. It owns its packs (lines of business), the numbers routed to them, and
its operator accounts, and it gets one bill. Every call bills to the org of the pack it was pinned to.
Operators are now accounts: sign-in picks one, and with billing on only an enabled account may claim a
call. That is identity, not security: there are no passwords, and the screen says so.

**A ledger of usage events, written as things happen.** Each chargeable fact is one append-only row
with:
- an item code and a quantity;
- the org, plus the call, operator or pack it came from;
- the price in force at that moment;
- a deterministic event id, so a retry, a duplicate report or a second API instance records it once.

| Item code | Unit | Recorded |
|---|---|---|
| `CALL-AI-SEC` | second | as each call state ends: answering, waiting for a person, claimed and bridging |
| `CALL-OPERATOR-SEC` | second | from the claim to the end, degraded included |
| `CALL-INTERP-SEC` | second | while live, only if the caller does not speak the staff's language (otherwise passthrough) |
| `CALL-OUTBOUND-ATTEMPT` | call | each dial |
| `TOOL-BUILTIN` / `TOOL-WEBHOOK` | request | each successful tool call (a refused or failed one did nothing billable) |
| `SEAT-PROVISIONED` | seat-month | each enabled account, each month (on creation, and by the leader each minute) |
| `SEAT-ACTIVE` | seat-month | each account that signs in or takes a call that month, once |

Call time is metered inside the same transaction as the state change that ends a stretch of the call.
It is recorded exactly when, and only if, the state change is, and is visible while the call is still
going, not only at the end. Both seat codes are always recorded; each org's price book decides which
one costs money.

**Prices.** Each org has a price book, one row per change:
- a code;
- an amount in micro-dollars (integers, never floats);
- the units it is per ("per 60 seconds");
- a rounding: `call` rounds each call's quantity up to a whole unit before pricing (telephony minutes),
  `exact` does not.

$0 is a price: everything starts at $0, tracked and shown, and charging is a price change. A new price
applies from the moment it is saved. Usage keeps the price it was recorded at, so a price change never
rewrites the past.

**Rating is a pure function** (`packages/domain/src/billing.ts`), like the dial gate. It groups usage
by code and price, and by call when rounding is per call, so a price change in the middle of a call
rates each part at its own price.

**Real time.** Recorded events go out on Redis (`desk:usage`). The admin Billing page streams them,
shows each as it arrives, and re-rates the month's statement. The ledger of a period exports as CSV
(codes, quantities and ids, never call content).

**Checked.**
- 13 Postgres tests and 11 rating tests: per-state metering, passthrough not billed as
  interpretation, duplicates billed once, tools and dials, both seat codes, disabled accounts, $0
  tracking, price changes not rewriting the past, the claim rule.
- Live: signing in recorded an active seat, and `eval:conversation` (all pass) recorded AI, operator
  and interpreted seconds per state and three built-in tool calls, billed to the clinic's org.

**Not done.**
- *Invoices, payment and tax.* The ledger is what an invoicing system (Stripe or similar) would read.
- *Model cost per call* (tokens, speech minutes) is not a billed item. The providers bill us for it,
  and it could become a pass-through code.
- (Done since, decision 21: operators see only their own org's calls.)
- *Usage is stamped with the API's clock.* A worker that reports late shifts a tool call by that
  delay, never across a whole month in practice.

## 21. Access per org, with the identity provider pluggable

**Context.** Billing made orgs real (decision 20), but any operator could still see and change any
org's calls, packs, numbers and secrets. A real customer would sign in through their own identity
provider (Auth0, Descope, Okta, Entra), and that should be configuration, not a rewrite.

**One principal per request.** Every `/api` request resolves to a `Principal` (`apps/api/src/access.ts`):
operator id, org id, role (`operator` or `admin`), and which provider vouched for it. Routes read the
principal, never headers or cookies. Only health, config and the desk's own sign-in are public; `/admin`
takes the same sign-in and the `admin` role, scoped to that org, and workers keep `INTERNAL_TOKEN`.

**Descope is the identity provider, and the source of truth for who someone is.** One provider, chosen
concretely rather than abstracted over:
- each org is a Descope tenant with the same id (`riverside`, `bayview`), so nothing maps one to the other;
- each person is a Descope user with the role `operator` or `admin` in their tenant;
- the browser signs in with the project's `sign-in` flow (magic link or Google, for people an admin has
  added). The React SDK refreshes the session (10-minute tokens) and keeps it in the `DS` cookie, which
  `/api` requests and the live event stream carry through the same-origin proxy: no token exchange;
- the API validates the token with `@descope/node-sdk` (signature, expiry, audience = the project) and
  reads the tenant and role from it. A person in several tenants works in the one chosen at sign-in
  (`dct`); no tenant, no desk role, or a tenant the desk has no org for is refused;
- the simulations exchange a Descope access key for a session in the org they name (`selectedTenant`).

`IdentityProvider.resolve(request) -> Principal | null` stays the one place credentials are read, so
the tests stand in their own provider. An earlier version carried the desk's own password-less sign-in,
a generic OIDC verifier and a token exchange; all were removed in favour of this one target.

Our operators table mirrors each person on their first request (id = the Descope user id; name = the
token's `name` claim, else the email; org and role as the token says, updated when they change). Billing counts seats from it and
calls name who claimed them; an account disabled there is refused even while Descope vouches for it.
The first request of a month counts the account's active seat.

**Scope enforced in the API and the store, not the screen.** Each row that needs it carries `org_id`:
calls (set with the pack pin, from the pack's org), outbound jobs and contacts, secrets, and packs.
Every query an operator can reach filters on the principal's org:
- calls, the live event stream, history, callbacks, claims, releases, hang-ups;
- outbound jobs (a job may only name its own org's pack);
- packs, versions, evals, number routes;
- secrets: keyed by org and name, so two orgs may each have a `claims-webhook`; a worker retrieves
  one only for a call of that org, and caches by org and name.

Another org's call, pack or job answers 404, not 403, so its existence does not leak. A claim acts as
the signed-in operator whatever the body says. Publishing, rollback, enabling, number routes and
secrets need an org admin; a new pack belongs to the org that published it.

**Checked.** Tests: Descope sessions with a stand-in for the SDK (tenant and role, audience, cookie or
bearer, several tenants and `dct`, no org, no role, unknown org, disabled, the mirror), and the API per
org (queue, history, detail, events, claim, packs, publish, roles, `/api/me`, the active seat). Secrets per org. Live: the conversation simulation passes signed in as an operator; signed in as Bayview's operator,
the desk shows none of the clinic's 176 calls.

**Not done.**
- People are added and given roles in Descope only; the desk lists them (from first sign-in) and can
  disable one, nothing more.
- No audit of who viewed which call.
- No platform operator above the orgs: an org admin sets its own org's prices, and sees and drains the
  workers every org shares.
- Database-level isolation (row-level security, or a schema per org) is not used: scoping is in the
  application, one indexed column per table.

**Found when checking the deployment page against the code (2026-11-30), and fixed (2026-12-01).**
- A pack's eval gated `enable()` only: a later publish went to calls at once, and `enabled_version`
  was never read. Now every version is gated (pack evals, point 3 above; migration 015 keeps each
  enabled pack on the version it was serving).
- One outbound hand-off refusal in `apps/intake/src/intake.ts` named the clinic and doses. It is now
  generic and points at the pack's outbound preamble, which already lists what only a person may
  handle (clinic: a dose, a result, a symptom; claims: coverage, a payment, a dispute).
- The intake worker used the SDK's CPU default. It now uses the same CPU-or-slots load as the
  interpreter (`apps/interpreter/src/load.ts`), with `INTAKE_SLOTS` (default 8, an estimate, not
  measured).
