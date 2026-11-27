# Scaling and draining

Plan, not built yet. Facts about LiveKit come from the installed agents-js 1.10.1 source and the docs
(Self-hosted deployments, Server options, Cloud pricing), read 2026-11-26. Every capacity number in this
file is a placeholder until measured; see "How we will measure".

## What scales, and on what

| Piece | Holds | Work per call | Scales on |
|---|---|---|---|
| Intake worker | One job per ringing or queued call, minutes | STT, LLM, TTS for one conversation | job slots, then CPU |
| Interpreter worker | One job per live call, up to the call's length | Two STT streams, LLM, TTS, resampling, noise filtering | job slots, then CPU |
| API | Nothing per call except in-memory heartbeats today | Requests, live event stream, reconciler | requests; one reconciler leader |
| Postgres | Calls and events | Small writes per call | not a concern at demo scale |
| LiveKit Cloud | Rooms, SIP, inference | | plan limits, not our servers |

The two worker types are separate pools on purpose: an interpreter call is heavier and lasts much
longer than an intake call, and a burst of incoming calls must not starve live interpretation.

## Admission: deciding a worker is full

LiveKit's default is CPU above 0.7. That reacts late for us. A call accepted at 0.5 CPU only gets
expensive seconds later, once its STT streams and TTS start, so a burst can be accepted onto one
worker before its CPU rises.

- **Self-hosted:** load = the larger of CPU and active jobs / job slots. The slot count comes from a
  measured CPU cost per call, with headroom. This is our `loadFunc`.
- **LiveKit Cloud hosting:** a custom load function and threshold are ignored. There, admission is CPU
  only, plus the plan's concurrent-session limit.
- **Full everywhere:** the call must still be answered. The intake answers first, so a call waiting for
  capacity hears "please hold" and can be offered a callback, never ringing out. The `unanswered`
  backstop in the API re-sends the intake to a call nobody picked up, but if every worker is full it
  waits like everything else.

## Autoscaling

Follow LiveKit's guidance, made concrete for two pools:
- Scale up **before** workers turn themselves away: at about 0.5 load for a 0.7 threshold.
- Scale up fast, down slowly. Calls are long, so a rise in load tends to last; scaling down means a
  drain, which takes as long as the longest call unless we hand calls over (below).
- Scale on the same signal the worker uses to refuse work (job slots and CPU), exported as a metric
  (see decision 4, OpenTelemetry). On Kubernetes, that is an HPA on a custom metric with a short
  scale-up and a long scale-down stabilization window.
- **The limit is often not our servers.** LiveKit Inference concurrency and concurrent agent sessions
  are 5, 20 and up to 600 on the Build, Ship and Scale plans. One interpreted call holds two STT streams
  and makes LLM and TTS calls; **to verify:** how many of those count against the limit. At 5, this
  could be two interpreted calls in total, whatever the autoscaler does.

## Draining

### Intake: plain drain
On SIGTERM the worker stops taking jobs and waits for its calls. Intake calls are minutes long, so a
drain timeout of about 10 minutes covers them. The default is 60 minutes.

### Interpreter: hand the call over instead of waiting it out
A plain drain holds an old worker for as long as its longest call, up to the 60-minute default. A
rolling deploy would then take an hour, and an autoscaler could not reclaim a busy machine. We already
replace dead interpreters (attempt numbers, fencing, the reconciler). A planned handover reuses that,
but **makes the new interpreter before breaking the old one**:

1. SIGTERM. The worker reports itself full, so the replacement lands on another worker, and asks the
   API for a handover.
2. The API records a pending attempt N+1 and dispatches it. The call stays `live` on attempt N.
3. Interpreter N+1 joins on **standby**: it subscribes and opens its STT streams, but publishes nothing
   the caller or operator can hear.
4. Interpreter N finishes the utterance it is speaking (its playout queue is empty), reports `released`,
   and leaves.
5. The API makes N+1 active. N+1 sees that on its next heartbeat and opens its permissions.
6. If N+1 never reports, N keeps working and the handover is retried. If N dies meanwhile, the normal
   replacement path takes over.

The expected gap is one heartbeat (about 1 s), at a pause rather than mid-sentence. The state machine
needs one addition, a `pendingAttempt` beside the active `bridgeAttempt`. Fencing stays as now: a
worker stays only while its attempt is active or pending.

What carries over: the call's glossary and language come from the brief. The rolling context of the
last few sentences, which keeps the translation consistent, is lost unless the old interpreter posts it
to the API at handover. **Plan:** post it.

### API: stateless enough to roll
- Live event stream clients reconnect by themselves and get a fresh snapshot.
- **Heartbeats go to a shared store with expiry, not Postgres and not fanout.** A heartbeat is written
  every second, matters for a few seconds, and is read by one component (the reconciler). Postgres
  would turn it into a row update per call per second, with nothing gained from durability or
  transactions. Fanout would copy every beat into every instance's memory: replicated state rather than
  none, which an instance restart loses anyway. Redis, one key per call and attempt with a 5 s expiry,
  lets any instance accept a beat; a missing key means a dead interpreter. The reconciler already
  tolerates a restart (it waits before reading silence as death).
- **LiveKit's room membership is the authority on presence; our heartbeat is the early warning.** It
  stays because it is faster to notice a dead process than waiting for LiveKit to drop the participant
  (how much faster: to measure).
- **Fence by eviction.** Today a replaced interpreter leaves when its heartbeat reply says so, which
  depends on it being healthy enough to read the reply. The API should also remove the stale
  participant through LiveKit's RoomService, which the server enforces even on a hung process.
- One reconciler at a time, chosen by a Postgres advisory lock. Deterministic event ids already make a
  second one harmless; the lock just avoids duplicate work.
- **Fanout is for the browser event stream:** an operator's screen may be connected to an instance
  other than the one that changed the call. Redis pub/sub, or Postgres LISTEN/NOTIFY to avoid adding
  Redis for this alone, replaces the in-process event emitter. The screen already re-syncs from a
  snapshot whenever it reconnects, so a missed message is repaired.

## Where it runs

| | LiveKit Cloud agent hosting | Self-hosted (Kubernetes) |
|---|---|---|
| Load function | CPU only, threshold fixed at 0.7 | ours: job slots and CPU |
| Autoscaling | managed | HPA on our metric |
| Drain window | up to the platform | `terminationGracePeriodSeconds` set to match the handover |
| Healthcare | HIPAA listed on the Scale plan and above | our own controls |

For the demo everything runs on one laptop. The choice above is a design discussion, not a build item.

## Measured (Day 6)
Results are in `docs/decisions.md`, decision 10: about 38% of one core per interpreted call with Krisp
(27% without), so a 4-vCPU pod is CPU-full at about 7 calls; a planned handover with no line lost or
doubled; a crashed interpreter replaced and live in about 8 s. The plan's own Inference limit decides
first today: 5 speech-to-text connections, so 2 interpreted calls on the free plan.

The design as planned, for reference:

## How we will measure (Day 6)
- **CPU and memory per call** for the intake and the interpreter, from N simulated callers
  (`spikes/fakeCaller.ts` or `lk load-test`), giving job slots per worker.
- **Saturation:** add calls until latency per stage or event-loop stalls exceed a limit. The SDK
  already warns when the host stops scheduling a job ("process not scheduled").
- **Handover gap:** SIGTERM the interpreter worker mid-call. Record the gap the caller hears and
  whether a sentence was cut, on the loopback recording as in the Day 1 tests.
- **Inference limit:** how many concurrent interpreted calls the current plan allows before requests
  are refused.

## Not doing
- Multi-region placement and failover.
- Load testing beyond one machine.
- Autoscaling the API: one instance, with the changes above ready if needed.
