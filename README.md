# Voice AI call desk with live interpretation

An AI answers or places a phone call, gathers why the caller is calling, and hands the call to a person
in a browser. Between a Spanish-speaking caller and an English-speaking operator, an interpreter
translates both ways in real time, with a check that holds back any sentence whose dose, number or
medication changed in translation. Built on LiveKit Agents for Node.js, with Fastify, Postgres, Redis
and OpenTelemetry.

The data is synthetic. This is not a certified medical interpreter and has not been assessed for HIPAA.

## What it does

- **Inbound and outbound calls.** A bilingual AI intake answers, talks in the caller's language, and asks
  for a person with a written brief. Outbound calls go through a gate (allowlist, consent, do-not-call,
  calling hours in the callee's time zone), dial once per attempt, and detect voicemail.
- **Handoff to a person.** The operator claims the call in the browser; the intake leaves and the
  interpreter joins. One room per call, separated by track permissions: the caller hears only the
  translation, never the operator's own voice.
- **Interpretation.** Speech-to-text, a sentence commit, LLM translation with a glossary and recent
  context, then text-to-speech. Measured: about 0.5 s from the end of a sentence to its translation.
  A dose guard checks numbers, units and medications before a sentence is spoken. Krisp removes
  background voices on the phone leg. OpenAI speech-to-speech is available behind the same interface,
  for comparison.
- **Resilience.** A crashed interpreter is replaced and live in about 8 s. A draining worker hands its
  calls over with no sentence lost. Stale interpreters are evicted by the server.
- **Operator screen.** Queue, brief, claim and take over, live captions with their translations, a hint
  when a second voice is on the caller's line, and a latency panel with each sentence's stages.

## Run it

Needs Node 24, pnpm, Docker Desktop, a LiveKit Cloud project and a Twilio SIP trunk. Copy
`.env.example` to `.env` and fill it in.

```
pnpm install
pnpm db:up && pnpm otel:up    # Postgres, Redis, and Grafana with an OpenTelemetry collector
pnpm sip:setup                # trunks and dispatch rule; safe to re-run
pnpm dev                      # API, intake worker, interpreter worker and operator screen together
```

- Operator screen: http://127.0.0.1:5173. Call the number in `.env`, or `pnpm demo:call` for a
  simulated Spanish caller waiting in the queue.
- Dashboard: http://127.0.0.1:3000/d/call-desk (admin / admin). Per-sentence delay by stage, dose
  guard decisions, and the agents' traces. No conversation text is exported.
- Before a real demo: `pnpm preflight` checks that development-only switches are off and services are up.

## Check it

```
pnpm typecheck && pnpm test   # unit and Postgres tests (Postgres must be up)
pnpm test:agent               # the intake with the real model
```

With `pnpm dev` running:

| Command | What it checks |
|---|---|
| `pnpm eval:call` | A two-sided interpreted call: details intact both ways, delay, captions, latency data |
| `pnpm eval:conversation` | A Spanish caller with the real intake, through handoff and hangup |
| `pnpm eval:outbound` | Outbound: a person, voicemail, no answer, a duplicate dial, blocked numbers |
| `pnpm eval:handover` | A worker drained mid-sentence, then the interpreter killed (needs `FAULT_INJECTION=1`) |
| `pnpm eval:speakerphone` | A family member on the caller's line, through the interpreter |
| `pnpm eval:interp` | 24 clinic sentences through the phone codec, clean and noisy, with and without Krisp |
| `pnpm eval:s2s` | The same sentences through OpenAI speech-to-speech (needs `OPENAI_API_KEY`) |

Simulations use fictional 555-01xx numbers and never ring a phone; outbound dialing is refused for any
number not in `DIAL_ALLOWLIST` (plus the desk's own number).

## Layout

| Path | What |
|---|---|
| `apps/api` | Control plane: call state, claims, dialer, reconciler, drain and handover |
| `apps/intake` | The AI intake agent and outbound dialing |
| `apps/interpreter` | The interpreter: bridge, cascade, dose guard, speech-to-speech, admission, telemetry |
| `apps/web` | The operator screen |
| `packages/domain` | Call state machine, events, entity extraction, the dial gate |
| `packages/tools` | The intake's tool registry |
| `packages/packs` | Domain packs: everything that makes the agents a clinic |
| `eval` | Model benchmarks, the interpretation eval, end-to-end simulations, stored results |
| `infra` | SIP setup and the Grafana dashboard |

## Read next

- `docs/decisions.md`: each decision with the measurement behind it, and what is still unproven.
- `docs/scaling.md` and `docs/models.md`: capacity, draining and handover; how the models were chosen.
