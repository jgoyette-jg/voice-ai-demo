# Product requirements: voice AI call desk with live interpretation

Written 2026-12-01. What the product is for, what is built, and what comes next. How each part works is in
`README.md`; why it was built that way, with the measurement behind it, is in `docs/decisions.md` (numbers
in brackets below are its entries).

The data is synthetic. This is not a certified medical interpreter and has not been assessed for HIPAA.

## Problem

A clinic (or any line of business) takes and places calls with people who do not speak the staff's
language. Today that means waiting for a remote interpreter, or not calling at all. Routine calls such as
reminders, scheduling and follow-ups need someone to answer at once, find out why the person is calling,
and get them to a person in a language they both understand, without a wrong dose or date being spoken.

## Users

- **Callers and patients**, on any phone, in their own language.
- **Operators**: clinic or business staff at a browser, who claim calls and talk through the interpreter.
- **Administrators** of an org: they edit packs, tools and secrets, and read billing.
- **Platform operations**: worker health, draining, quality.

## Goals

1. Every call is answered at once, in the caller's language.
2. A person can take over any call, with a written brief, and keep talking through live interpretation.
3. No critical detail (number, dose, unit, medication, identifier) is spoken changed in translation.
4. A new line of business is data (a pack), not code, and takes calls only after its own eval passes.
5. Every number shown to a customer is measured and traceable to a stored run.

## Built (as of the demo)

| Area | What it does | Measured |
|---|---|---|
| Intake | Answers or places the call, talks in the caller's language, writes a brief, asks for a person | People heard about 1.4 s after "¿Bueno?" [17] |
| Outbound | Gate (allowlist, consent, do-not-call, calling hours), one dial per attempt, machine detection | People 16/16, none taken for a machine [17] |
| Handoff | Operator claims in the browser; intake leaves; interpreter joins; one room, track permissions | Claim race: one winner of 50 [2] |
| Interpretation | Cascade per direction: STT, sentence commit, LLM translation with glossary and context, voice | Live p50 1.7 s, p95 2.9 s, 5 sentences [7] |
| Guard | Holds back a sentence whose critical details changed; one retry; then not spoken | Clinic 24/24, claims 16/16 [8, 19] |
| Resilience | Crash replacement, make-before-break handover on drain, fencing by attempt | About 8 s to replace; handover with no line lost [10] |
| Packs | Versioned per line of business, pinned per call, enabled only after an eval | Two packs on the same code [19] |
| Billing | Usage events with item codes, price book per org, live ledger | |
| Access | Descope, tenants as orgs, every operator route filtered by org [21] | |

## Not in scope for the demo

Certified medical interpretation; HIPAA assessment; a real Spanish speaker in testing; scale beyond one
machine; in-person interpretation on a shared device; languages other than English and Spanish.

## Next: interpretation latency (after the demo)

**Decision:** no changes to the interpreter before the demo. The demo runs as measured; these are the
next work items, in order of payoff.

**Baseline** (simulated call through LiveKit Cloud [7]; LLM and voice timings from `docs/models.md`):

| Sentence | STT | Commit | LLM | Voice | End of speech to first translated audio |
|---|---|---|---|---|---|
| Ends in `.`, `?` or `!` | ~150 ms | 0 | 145–220 ms | ~90 ms | 394–441 ms |
| No end punctuation | ~150 ms | ~700 ms | ~200 ms | ~90 ms | ~1.1 s |
| Guarded (critical details) | ~150 ms | 0–700 ms | whole translation | after it | slower |
| Behind another sentence | | | | | plus queue, up to 2.8 s |

The live call measured p50 1.7 s and p95 2.9 s across all of these, from a laptop.

**Rule for every item:** no sentence is heard before it is committed and, if it has critical details,
checked. Each item is proven by `eval/sim/interpret.ts` before and after (stage timings) and
`pnpm eval:interp` (critical errors stay at 0 of 24 on clean audio).

### L1. Translate during the commit wait (done 2026-12-02)

- When a final transcript arrives without end punctuation, start the translation and the voice at once,
  and buffer the audio without playing it.
- If the sentence commits unchanged, play the buffered audio. If more words arrive first, cancel the
  draft (LLM and TTS streams closed, not abandoned) and start again from the longer text.
- Guarded sentences run the guard on the draft too; a draft that fails is never voiced.
- **Done when:** an unpunctuated sentence's `llm` and `tts` stages overlap its `commit` stage, saving about
  300 ms; LLM requests per sentence are reported, so the extra cost is visible.
- **Result.** Built in `cascade.ts` (`drafts`, on by default; `INTERP_DRAFTS=0` turns it off). A draft's
  captions, guard report and conversation context are held and released only when it is adopted, so a
  sentence that was never committed is never shown, logged or given to the translator. Unpunctuated
  sentences through the real model and voice (`eval/interp/drafts.ts`, n=18 each): final transcript to
  first translated audio p50 1459 ms off, 740 ms on (p90 1598 / 1179 ms): 719 ms saved, more than
  estimated because the model's first token took about 500 ms, not 145–220 ms. With drafts on most such
  sentences play the moment they commit (`llm 0, tts 0`). `pnpm eval:call`: 3 of 3 pass both ways; only
  2 of 19 sentences were unpunctuated there, so the call totals barely move. Cost: 23 LLM requests for
  19 sentences against 19 (+21%): a draft of a sentence's first piece is paid for again when the rest
  arrives. Each sentence's `requests` and `drafted` go with its stage timings. `pnpm eval:interp`: 0
  critical errors of 24 on clean audio, as before.

### L2. A smarter end of sentence

**Done 2026-12-02 (part):** the wait for quiet now holds while the speaker is audibly still talking
(the audio level of the incoming frames, with no transcription delay) or a partial transcript arrives,
capped at 4 s (`apps/interpreter/src/commit.ts`). Partials alone came too late. `pnpm eval:call` checks
that "Tomo metformina, quinientos miligramos, dos veces al día." is never cut at a comma pause.
Still open: Deepgram's endpointing is 25 ms (the plugin default), so it often ends a piece with its
own period at a short pause ("Tomo metformina."), which commits at once. Next: measure endpointing at
about 300 ms (each sentence's final arrives about 0.3 s later); and committing sooner than 700 ms, below.

- Commit sooner (about 300 ms) when the pending text reads as complete. Keep 700 ms when it ends on a
  connective (`y`, `pero`, `que`, `and`, `but`, `because`) or a number still being spoken.
- Alternative to evaluate: the recognizer's own end-of-turn signal (Deepgram Flux, already the STT fallback).
- **Before shipping:** the split-negation eval cases asked for in [8], so a negation is never translated
  apart from its verb.
- **Done when:** unpunctuated sentences approach the punctuated 394–441 ms, and the negation cases pass.

**Done 2026-12-02 (the shorter wait), and a safety fix it found.**
- **The negation eval** (`eval/interp/negationSplit.ts`): 25 sentences whose meaning rests on a negation,
  each also without its commas (recognizers drop them), cut at every word boundary. Both pieces go through
  the real translator in order, as the cascade does, and a judge on another provider reads the two lines
  heard in a row. Cuts are labelled by what the commit rule does there.
- **What it found first, on the existing path:** with 700 ms, a pause that cuts a sentence already flips
  negations. The model translated the rest as a sentence of its own. "No, no tengo | alergia a la
  penicilina" became "No, I don't have any. / I have a penicillin allergy." "Ya no | tomo la warfarina"
  became "Not anymore. / I take warfarin." 37 of 289 such cuts failed.
- **Fixes:**
  - A piece that ends on a negation ("Ya no", "You don't") now waits 1.5 s of quiet for its verb
    (`endsNegated`), not 700 ms. First built with the 4 s cap used for "setenta y"; cut to 1.5 s because a
    caller's plain "no" without the recognizer's period would have left the operator 4 s in silence. A
    verb that is coming arrives within about a second.
  - A piece that follows one committed without end punctuation, within 5 s, is translated as the rest of that
    sentence. The translator is told the earlier words and that a negation at its start is not a reply
    (`TranslationRequest.continues`).
  - After both fixes, cuts the rule allows: 46/46 kept the negation (early), 220/233 (full wait). A rerun
    gave 44/46 early: both failures were "Your results came | back normal", heard as "returned to normal",
    a phrasal verb split, the negation intact. Cuts right after a bare negation still fail 21 of 56; those
    pieces now wait 1.5 s of quiet for the rest, so such a cut needs a pause that long.
- **The shorter wait** (`readsComplete`, `INTERP_COMPLETE_MS`, default 300; 700 turns it off):
  - Only a piece that reads as finished commits after 300 ms of quiet: at least three words, not ending on an
    article, auxiliary, preposition, pronoun or comma, and no number in its last two words ("500 miligramos |
    dos veces al día" was split once in `eval:call` before that rule).
  - No negation or limiting word anywhere ("stop", "only", "hasta"): "Never take it | on an empty stomach"
    and "Stop taking it | only if you get a rash" were the dangerous early cuts.
  - The voice-activity hold still applies.
- **Result, honestly small.**
  - Bench (`eval/interp/drafts.ts 3 on,l2`, final transcript to first audio, n=3 each): a finished-looking
    sentence without a guard went from about 700 ms (L1) to 560–830 ms, saving about 100 ms.
  - A guarded one gains nothing: its check takes longer than 300 ms.
  - With L1's drafts hiding the wait, the floor is now the model and voice, not the commit. The punctuated
    394–441 ms is not reached.
  - `pnpm eval:call`: 6 of 6 pass after the changes. Two eval fixes: the details check now counts a first
    piece heard before the speaker finishes, and a line's last piece may end on the recognizer's comma.
  - No extra LLM requests.
  - `pnpm eval:interp` (`interp-2026-12-02-22-00`): clean audio 24/24 voiced intact, 0 critical errors, as
    before. Noisy without Krisp: the same one background-voice error as every run.

### L3. Reuse one voice per language (done 2026-12-02)

- `apps/interpreter/src/agent.ts:50` creates a TTS object for every sentence, and `cascade.ts` closes it
  after each, which likely opens a new provider connection per sentence. Keep one per language per lane,
  closed at the end of the call.
- **Done when:** the `tts` stage is measured before and after; the saving is recorded, whatever it is.
- **Result.**
  - Confirmed: each Inworld voice object holds its own WebSocket (the plugin's `WSConnectionPool`), so
    a voice per sentence meant a new connection per sentence.
  - Now each lane keeps one voice per language for the call (`KeptVoices` in `cascade.ts`), closed at
    the end of the call. The cascade closes only its per-sentence stream.
  - The voice alone (`eval/interp/voiceReuse.ts`, n=24 each): text to first audio p50 239 ms with a new
    voice, 108 ms with a kept one (p90 405 / 128 ms).
  - In calls (`pnpm eval:call`, 3 runs each, the server's `tts` stage): p50 208 ms before, 134 ms after
    (p90 321 / 197 ms). 3 of 3 pass.
  - **To watch:** the fallback adapter now lives for the whole call. If Inworld fails mid-call, the call
    stays on the fallback voice until the SDK's recovery check brings Inworld back. Before, each sentence
    tried Inworld first.

### L4. Synthesize while the guard checks (measured 2026-12-02: not worth it, not shipped)

- For a guarded sentence, stream the translation into the voice as it arrives, but hold the audio until
  the comparison passes. On a mismatch, discard the audio and retry as today.
- **Done when:** guarded sentences lose about 90–180 ms (the voice's first audio); the held-back count in
  `eval:interp` is unchanged.
- **Result: built, measured, not shipped.**
  - Built: each guarded attempt streamed into its own voice stream, audio held until the verdict, a
    failed attempt's stream dropped unheard.
  - Measured (`eval/interp/guardVoice.ts`, 24 guarded sentences each way, real model and voice): voice
    stage, verdict to first audio, p50 104 ms before, 77 and 79 ms after. Final transcript to first
    audio: 634 ms before, 658 and 605 ms after, so the total is inside the noise.
  - Why so little: the Inworld plugin starts audio at a sentence boundary, and a guarded translation is
    usually one sentence, so the voice cannot get ahead of the verdict. Only the stream's setup overlaps,
    and L3 had already made that cheap.
  - About 25 ms did not justify a new audio-holding path in the code that keeps wrong doses off the line.
    The bench stays, to re-measure if translations become multi-sentence or the voice starts on partial
    text.

### L5. Choose the LLM host for speed

- The same model measured 212 ms to first token through LiveKit Inference and 893 ms direct from Google;
  GPT-5.4 mini direct, first today, 435 ms. Measure Cerebras (already wired as a fallback) and re-measure
  Inference.
- Keep the prompt's fixed part (setting, rules, glossary) first so providers can cache it; it already is.
- Optional, guarded sentences only: send to two providers and take the first answer.
- **Done when:** `docs/models.md` has the new first-token medians and `LLM_ORDER` follows them; any
  provider added has an agreement suitable for health data before real patients.

### L6. Run the workers next to the providers

- Deploy the workers in the same region as the LiveKit Cloud edge and the model providers (the AWS layout
  on the deployment page).
- **Done when:** the live call is re-measured from there, and mouth-to-ear is measured from a recording,
  separately from the server's stages.

### L7. Shrink the queue without dropping anything

- When more than one sentence is waiting, speak 10–15% faster. Never shorten translations.
- **Done when:** queue time under overlapping speech is measured before and after, and a listener check
  confirms the faster speech is still clear for older patients.

### Not planned

- **Speech-to-speech for speed.** It starts about 0.8 s before the speaker finishes, but spoke 3 of 24
  critical errors with no way to hold them back [12].
- **Shorter translations** asked of the LLM: trades fidelity for time.

## Next: call recordings (planned)

**Today:** in production no audio is kept. The intake's LiveKit session recording is off
(`record: false`), the interpreter runs no session, and nothing starts an Egress. What is kept is text:
the interpreted transcript (`transcript_lines`), stage timings, events, the brief and tool names. For
testing, `pnpm dev --record` runs the local recorder service (`apps/recorder`), which saves each call as
one stereo file, `recordings/<room>.wav` (decided 2026-12-02: one file per call, not one per track).

**Goal:** when a translation is questioned, hear what was said and what each side actually heard.

- **One file per call, two channels.** Left is the caller's side: their phone line and everything they
  heard (the AI intake, and the interpreter's Spanish output, `to-customer`). Right is the operator's
  side: their mic and the interpreter's English output (`to-operator`). One mono mix would put the
  original speech and both translations on top of each other. The local recorder already does this:
  each track is a temporary part on the call's clock, mixed into the one file when the call ends and
  then deleted, so a replacement interpreter's audio lands in the same file. In production the same
  mix would come from Egress (the tracks, mixed by us after the call), stored as below.
- **Started by the API** when the interpreter reports `bridge_ready`, stopped on hangup; never by a
  worker, so a crashed interpreter cannot leave a recording running or stop one early.
- **Lined up with the transcript:** each transcript line and stage timing gets an offset into the
  recordings, so the Transcript tab can play the sentence heard and the sentence spoken.
- **Opt-in per org**, off by default, as session recording is today.

**Before real calls:**
- **Consent.** Some US states require every party's consent to record. The greeting says the call may
  be recorded, in the caller's language, and the operator is told on screen; a caller who objects can
  be served unrecorded.
- **Storage.** Encrypted object storage in the same region as the workers, a retention period per
  org, deletion on request, and an access log of who played what. The same rules then cover
  `transcript_lines`, which has no retention rule yet.
- **Cost.** Egress is billed per track per minute: four tracks for each interpreted minute, mixed into
  one file afterwards. Recorded
  minutes go on the usage ledger as their own item code, so they are visible on the billing page.

**Done when:** a test call through `pnpm sim:caller` produces one playable stereo file with both sides; the Transcript tab
plays any sentence from both sides; a call with recording off produces none; and the consent line is
heard before the intake asks anything.

## Other known gaps

Collected 2026-12-02 from `docs/decisions.md`, `docs/scaling.md`,
`docs/tools.md` and the first outbound call to a real phone. Each item says where it was found. Items
fixed since are under "Closed" at the end.

### Data and compliance

- **The SIP trunk is not encrypted.** The outbound trunk signals over TCP (`infra/sip/setup.ts`) with no
  media encryption set. Real patient calls need SIP over TLS and SRTP on both ends.
- **Provider agreements:** business associate agreements with every model provider before health data.

### Who can speak in the room

- **Whisper and barge are not built.** Listener tokens get no publish right; nothing grants it yet [1].
- **One private API.** Track permissions go through `rtc-node`'s native client (`audience.ts`), so
  `rtc-node` stays pinned at 1.2.3 and `pnpm spike:one-room` must pass before any upgrade [1].

### Recovery

- **The faster replacement after a full reconnect is not measured live** (Closed, below): unit-tested only.
- **The warm-up is a fixed 15 s**, not a ready signal: the SDK offers none. A slower machine may need longer
  (`INTAKE_WARMUP_MS`, `INTERPRETER_WARMUP_MS`) [10].
- **One crash recovery in four took 15.5 s** instead of about 8 s: LiveKit took 7 s to assign the job.
  Cause not found [10].
- **Eviction of a stale interpreter is unit-tested only.** In live runs the old one always left by
  itself [10].
- **Unexplained:** one 0.2 s gap and one 0.1 s dip in the interpreter's audio with no forced event near
  them (`docs/decisions.md`, What a caller actually receives).

### Latency

- **The operator's first short phrase sometimes gets its final transcript about 1.55 s late**
  (1552 and 1560 ms, reproduced twice). Cause not found [7, 8].

### Capacity

- **The intake's 8 call slots per worker are an estimate** (about half an interpreted call's work); the
  interpreter's 4 come from a measured CPU cost (`docs/scaling.md`).
- **The ceiling with providers called directly is not load-tested:** CPU or a provider's rate limit,
  whichever comes first. Only Google's Gemma limit has been hit, in tests (`docs/scaling.md`).
- **On LiveKit Cloud agent hosting the custom admission is ignored**: only CPU and the plan's session
  limit apply. The slot-based admission works only when self-hosted (`docs/scaling.md`).

### Testing on real phones

- **Answering-machine timing is measured on simulated calls** [17]. The first call to a real phone
  (2026-12-02, call `97cf4678`) took 6.9 s of speech before it decided "human", against about 1 s for a
  plain "¿Bueno?". One call; not explained.
- **`room_io` logged an error when the caller hung up** on that call, and the intake logged two warnings
  during it; their text was cut off. A simulated call since, with the full messages, logged
  "function output missing the corresponding function call, ignoring" three times and "rotateSegment
  called while previous segment is still being rotated" once (both from the SDK). Whether these are the
  same warnings is not known.
- **The second call decided "human" in 2.7 s** (call `1f303e62`, 284 ms of speech): two real calls,
  6.9 s and 2.7 s. Still too few to say what is typical.
- **Test with the phone's own call translation off.** Both real calls to the test phone looped: the
  agent repeated its question until it gave up. The transcript of `1f303e62` shows why: Google's live
  call translation was on. It announced itself in Spanish ("Llamada traducida en vivo por la IA de
  Google…"), then played the agent's own lines back, translated and in a cloned voice ("I can only
  answer in Spanish or English", "Are you Paciente Dupreba?"). The agent took them as the caller's answers,
  and the code's language switch rightly followed the four English words. Not our bug, so no fix
  planned; a patient with it on would get the same loop. The language switch has not yet been heard on
  a real phone with it off.

### Closed (2026-12-02)

- **Three tools per phase, not four: the language is decided in code** (`apps/intake/src/language.ts`).
  `set_language` is gone from both packs (clinic 10, claims 3, both passed `pnpm eval:pack` and are
  live). Before each reply the intake reads the language speech-to-text heard most of the caller's turn
  in, and switches the voice and names the reply language in its instructions. Until the caller is
  heard in the call's language one word switches it ("Hola" after the greeting); after that it takes
  two, so an "OK" does not flip a Spanish call. Agent eval before: 11/11 tests right on 4 of 4 tries;
  after: 13/13 (two new language tests). A Spanish caller's first reply no longer waits for the model
  to switch first: 2.1–2.4 s to the first reply before, 1.5–1.6 s after, median of 10, text in
  (`eval/agent/firstTurn.ts`). Older pack versions keep their `set_language`; its handler stays.

- **Transcript retention, deletion and access log** (`migrations/017_transcript_retention.sql`). Each org
  keeps an ended call's transcript `transcript_retention_days` (30 by default) after the call ends; the API
  deletes older ones about hourly. An org admin deletes one on request (`DELETE /api/calls/:id/transcript`),
  reads who read it (`GET .../transcript/access`) and sets the days (`PUT /api/retention`). Every read,
  deletion and expiry is logged with who and how many lines, never the text.
- **A replacement intake resumes in the right phase.** The API sends the call's state; the intake waits
  for a person only if the call was `offered`, otherwise picks the conversation back up.
- **Unexpected publishers are removed.** Anyone publishing in a call room who is not the phone leg, one of
  our agents or the operator is removed on the next reconcile pass [1].
- **A full reconnect is replaced at once.** The interpreter's job reports itself `bridge_lost` when it ends
  unexpectedly, and the API sends the next attempt then, instead of after 5 s of missed heartbeats.
- **Both workers wait to warm up.** The intake now reports itself full for its first 15 s, as the
  interpreter already did, so no call is sent to it before its job processes have loaded.
- **The AI intake's conversation is kept** (migration 018): each finished turn, the AI's and the caller's,
  in `transcript_lines` as caption ids `intake:<job>:<n>`, under the same retention and access log. The
  Transcript tab shows it as "Before the handoff", above the interpreted sentences.
- **Retention and deletion have a screen.** Admins see "Delete transcript" and "Who read it" on the
  Transcript tab, and set the days on Settings. Not yet checked in a browser by hand.
- **Test calls leave evidence.** `pnpm dev` keeps every log line in `logs/` and shows warnings by their
  message; `pnpm dev --record` also records each call as one stereo file (left the caller's side,
  right the operator's), now including the AI intake (its audio lock had kept the recorder out). The OpenTelemetry collector is still started separately.
