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
  calling hours in the callee's time zone), dial once per attempt, and detect voicemail, full mailboxes
  and phone menus. A person hears the agent about 1.4 s after saying "¿Bueno?".
- **Handoff to a person.** The operator claims the call in the browser; the intake leaves and the
  interpreter joins. One room per call, separated by track permissions: the caller hears only the
  translation, never the operator's own voice. On an outbound call the AI cannot hand off until the
  patient has answered: the clinic knowing why it called is not the patient asking for anyone.
- **Interpretation.** Speech-to-text, a sentence commit, LLM translation with a glossary and recent
  context, then text-to-speech: about 1.1 s from the end of a sentence to its translation starting. A
  dose guard checks numbers, units and medications before a sentence is spoken. Krisp removes
  background voices on the phone leg. OpenAI speech-to-speech is available behind the same interface,
  for comparison.
- **Resilience.** A crashed interpreter is replaced and live in about 8 s. A draining worker hands its
  calls over with no sentence lost. Stale interpreters are evicted by the server. When a model provider
  runs out of credits, the call screen says the caller cannot hear the operator.
- **Generic agents, one pack per line of business.** Nothing in the agents' code knows it serves a
  clinic. A pack is versioned data, edited in the browser and published without a deploy. It holds:
  - the instructions, greeting, scripts and voices;
  - its language pair;
  - what the guard holds a translation to (terms, units, identifiers);
  - the details its brief collects;
  - its outbound reasons and calling policy;
  - its tools;
  - its own eval set.

  The number a caller dialed picks the pack, and an outbound job names its own. Each call keeps the
  version it started with. A pack takes calls only once its eval passed on the live models. Two packs
  are seeded on first start: the Riverside Clinic and Bayview Demo Insurance (claims). Tools can call
  webhooks, signed with secrets stored encrypted.
- **Billing per org, in real time.** An org (a customer) owns its packs and its operator accounts.
  Every chargeable fact becomes a usage event with an item code the moment it happens:
  - call seconds with the AI, with an operator, and interpreted;
  - each dial;
  - each tool call;
  - provisioned and active seats.

  Each org's price book rates them, and a $0 price tracks without charging. The Billing page updates
  live and exports the ledger as CSV.
- **Operator screen.** The queue, the AI's brief, claim and take over; the live call with captions and
  their translations, sentences held back for read-back, a hint when a second voice is on the line, and
  a latency panel; wrap-up; call history and callbacks; outbound jobs; the pack and tool editors;
  secrets; and operations (health, workers, drain, quality). `?demo` runs every screen on synthetic
  data without the API.

## Architecture

```mermaid
flowchart LR
  phone[Phone] -- Twilio SIP --> lk
  subgraph lk[LiveKit Cloud]
    room[One room per call<br/>caller, AI or interpreter, operator]
  end
  browser[Operator screen<br/>React] -- WebRTC --> room
  browser -- REST + live events --> api
  subgraph ours[Our services]
    api[API<br/>Fastify]
    intake[Intake worker]
    interp[Interpreter worker]
  end
  intake -- joins --> room
  interp -- joins --> room
  intake -- events, heartbeats --> api
  interp -- events, heartbeats --> api
  api -- dispatch, tokens, SIP dial, evict --> lk
  api --> pg[(Postgres<br/>calls, events, packs,<br/>outbound, secrets)]
  api --> redis[(Redis<br/>heartbeats, drain,<br/>announcements)]
  intake --> models[Model providers<br/>Deepgram, OpenAI, Google,<br/>Inworld, or LiveKit Inference]
  interp --> models
  intake -. traces, metrics .-> otel[Grafana<br/>Tempo, Prometheus]
  interp -. traces, metrics .-> otel
```

- **The API** owns call state: an append-only event log in Postgres, projected into a `calls` row
  changed only by compare-and-set. It hands out room tokens, dispatches agents, dials, runs the
  reconciler (one leader, by a Redis lease) and serves the operator screen's REST routes and live event
  stream. `/admin/*` routes (health, preflight, workers, drain, billing) need an org admin, and show only that org.
- **The workers** run one process per call. The intake is an `AgentSession` with tools; the interpreter
  is two pipelines (caller to operator, operator to caller) without a session. Both report to the API
  over internal routes (`INTERNAL_TOKEN`) and fetch their pack version and any secret a tool needs.
- **Packs** decide everything domain-specific; the code supplies what is not (see
  `docs/decisions.md`, 14 and 19):
  - **Where they live: Postgres, not the repo.** Each version is an immutable row in `pack_versions`;
    `packs` points at the newest (`active_version`) and at the live one new calls get
    (`enabled_version`, moved only by a passing eval). They are published from the Packs screen or
    `POST /api/packs/:id`: no build, no deploy. Workers fetch versions from the API, cache each for the
    life of the process, and hear of a new live version on Redis (`desk:packs`).
  - **What the repo holds:** the schema and validation (`packages/packs/src`), and the seed files
    `packages/packs/seed/*.json`. A seed is only version 1 of a pack, written into an empty database,
    and a worker's fallback if the API has never answered. Editing a seed changes nothing in a running
    desk: publish instead.
  - **Which pack a call gets:** the API pins each call to one version when the call starts. It is
    chosen by the number dialed (inbound), the job (outbound), or the desk's default (`DESK_PACK`).
  - **The guard:** reading numbers is the language's job (`packages/domain/src/languages.ts`). What
    else is critical comes from the pack.
  - **Calling windows:** these are named policies, and a pack picks one.
- **Redis** carries what is short-lived or announced: heartbeats with expiry, drain flags, the reconciler
  lease, and announcements on `desk:calls`, `desk:packs`, `desk:secrets` and `desk:inference` (a model
  provider refusing for credits).
- **Models** come from LiveKit Inference (`MODELS=inference`) or from each provider with its own key
  (`MODELS=direct`, the current setup): Deepgram Nova-3 for speech-to-text, GPT-5.4 mini then Gemma 4
  31B for translation and the intake, Inworld then OpenAI for voices, GPT-4.1 mini for answering-machine
  detection. All in `apps/interpreter/src/models.ts`; how they were chosen is in `docs/models.md`.
- **Access per org** (`docs/decisions.md`, 21): every `/api` request resolves to one principal (operator,
  org, role) and every query filters on its org: calls, the live stream, history, outbound jobs, packs,
  number routes and secrets. People sign in with Descope: each org is a Descope tenant, each person a
  user with the role operator or admin in it (`apps/api/src/access.ts`, `DESCOPE_PROJECT_ID`).
- **Billing** (`docs/decisions.md`, 20): usage events go to an append-only ledger in Postgres.
  - Call time is metered inside the state change that ends each stretch of a call; the rest as it is
    reported.
  - Events are announced on `desk:usage` for the live Billing page.
  - Rating is a pure function in `packages/domain/src/billing.ts`.
- **Telemetry**: every span carries `call.id`. In Grafana, the desk dashboard's Call id box lists one
  call's traces (the intake's, and one per interpreter with each sentence inside); History links to it.
  No conversation text is exported.

## Run it

Needs Node 24, pnpm, Docker Desktop, a LiveKit Cloud project and a Twilio SIP trunk. Copy
`.env.example` to `.env` and fill it in: LiveKit, the desk's number and trunk, `INTERNAL_TOKEN`,
`SECRETS_KEY`, and for `MODELS=direct` the provider keys (`DEEPGRAM_API_KEY`,
`OPENAI_API_KEY`, `INWORLD_API_KEY`, optionally `GOOGLE_API_KEY`). `LLM_ORDER` sets the LLM fallback order.

```
pnpm install
pnpm db:up && pnpm otel:up    # Postgres, Redis, and Grafana with an OpenTelemetry collector
pnpm sip:setup                # trunks and dispatch rule; safe to re-run
pnpm dev                      # API, intake worker, interpreter worker and operator screen together
pnpm dev --record             # the same, and records every call locally: recordings/<room>.wav, one stereo file per call
```

- `pnpm dev` writes every log line, debug included, to `logs/dev-<start time>.log`; the console shows
  warnings and errors by their message. For a call to a real phone, use `--record` and have
  `pnpm otel:up` running, so the call can be investigated afterwards.

- Operator screen: http://127.0.0.1:5173 (http://127.0.0.1:5173/?demo for synthetic data). Call the
  number in `.env`, or `pnpm demo:call` for a simulated Spanish caller waiting in the queue.
- Dashboard: http://127.0.0.1:3000/d/call-desk (admin / admin). Per-sentence delay by stage, dose
  guard decisions, recent traces, and one call's traces by its id.
- Before a real demo: `pnpm preflight` checks that development-only switches are off, credentials and
  services are present, and that each model provider answers.

## Check it

```
pnpm typecheck && pnpm test   # unit and Postgres tests (Postgres must be up)
pnpm test:agent               # the intake with the real model, including outbound handoff rules
```

With `pnpm dev` running:

| Command | What it checks |
|---|---|
| `pnpm eval:call` | A two-sided interpreted call: details intact both ways, delay, captions, latency data |
| `pnpm eval:conversation` | A Spanish caller with the real intake, through handoff and hangup |
| `pnpm eval:outbound` | Outbound: a person, voicemail, no answer, a duplicate dial, blocked numbers |
| `pnpm eval:amd` | Answering-machine detection: 8 greetings and 3 machines, how long a person waits |
| `pnpm eval:packs` | A pack published mid-call is not live until its eval passes, then reaches the next call only; a webhook tool, signed |
| `pnpm eval:pack <id>` | A pack's own eval sentences through the live translation and guard, on its newest version; a pass lets the pack be enabled, and puts that version live |
| `pnpm eval:secrets` | Secrets stored, never listed, retrieved by workers with an audit, rotated live |
| `pnpm eval:handover` | A worker drained mid-sentence, then the interpreter killed (needs `FAULT_INJECTION=1`) |
| `pnpm eval:speakerphone` | A family member on the caller's line, through the interpreter |
| `pnpm eval:interp` | 24 clinic sentences through the phone codec, clean and noisy, with and without Krisp |
| `pnpm eval:s2s` | The same sentences through OpenAI speech-to-speech (needs `OPENAI_API_KEY`) |

Simulations use fictional 555-01xx numbers and never ring a phone; outbound dialing is refused for any
number not in `DIAL_ALLOWLIST` (plus the desk's own number). `eval/sim/uiCall.ts` holds calls waiting
for a person, with no phone and no models, for trying the screen by hand.

## Layout

| Path | What |
|---|---|
| `apps/api` | Control plane: call state, claims, history, dialer, reconciler, drain and handover, packs, secrets, admin |
| `apps/intake` | The AI intake agent, outbound dialing and answering-machine detection |
| `apps/interpreter` | The interpreter: bridge, cascade, dose guard, speech-to-speech, admission, telemetry, and the model factory both workers use |
| `apps/web` | The operator screen: shell and routes, shared components, one folder per area under `src/pages` |
| `packages/domain` | Call state machine, events, the languages the desk supports, the guard (built from a pack's rules), the dial gate and calling policies |
| `packages/tools` | The intake's tool registry |
| `packages/packs` | Pack schema and validation (eval references included), rendering, the worker cache, and the seeds (version 1 of the clinic and claims packs; the packs themselves live in Postgres) |
| `eval` | Model benchmarks, the interpretation eval, end-to-end simulations, stored results |
| `infra` | SIP setup and the Grafana dashboard |
| `patches` | A fix to the Deepgram plugin, applied on install, so diarized words keep their speaker |

## Read next

- `docs/decisions.md`: each decision with the measurement behind it, and what is still unproven.
- `docs/models.md`: how the models were chosen, and the current setup.
- `docs/scaling.md`: capacity, admission, draining and handover.
- `docs/tools.md`: the tool registry. `docs/ui-spec.json`: the operator screen's design spec.
