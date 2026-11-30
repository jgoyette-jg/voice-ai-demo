# How the evals are measured

No single framework covers a system like this one. Each eval follows the accepted method of its own
field, and this page says which, so every number can be compared with published work or questioned on
known terms. Researched 2026-11-30; sources at the end.

## Reporting rules for every eval

- **A rate comes with its interval.** Wilson score intervals (`wilson()` in
  `packages/domain/src/evalStats.ts`). The usual mean plus or minus 1.96 standard errors (Miller 2024)
  is wrong near 0% or 100% on small sets (Bowyer et al. 2025), and our sets are 16 to 24 sentences.
  24 of 24 is reported as "24/24 (95% CI 86-100%)", never "100%".
- **Latency is a distribution.** Median, 95th percentile and maximum, with the count.
- **Agent behavior is repeated.** pass^k (tau-bench): the chance that all k tries succeed.
- **Say what is counted.** Each error type and each convention is named in the output.

## What each eval measures

| Eval | Method | Reports |
|---|---|---|
| `pnpm eval:pack <id>` | The pack's own sentences through the live translation and guard. MQM annotation by an LLM judge (Freitag et al. 2021 weights; categories as in WMT's MQM). chrF against each reference. | Intact rate with interval; MQM errors by category and severity, and how many have consequences; chrF mean and 10th percentile |
| `eval/metrics/learned.py` | COMET (`Unbabel/wmt22-comet-da`) on the same results, and chrF re-scored by sacreBLEU to check ours. Python 3.12 venv (`.venv-metrics`), run separately; CPU is enough for these sizes. | COMET per sentence and mean; chrF agreement |
| `pnpm eval:agent [k]` | The intake's real-model tests run k times; pass^k as defined by tau-bench, estimated C(c,k)/C(n,k) | Passes per test out of k; pass^1 with interval; pass^1 to pass^k |
| `pnpm eval:amd` | A confusion matrix; there is no shared AMD benchmark. Twilio's convention: a false machine is a person called a machine, a false human a machine called a person | Matrix; false-machine, false-human and unknown rates with intervals; wait p50, p90, p95, max |
| `pnpm eval:call` | Two-sided interpreted call | Heard latency per direction and server stage total: n, p50, p95, max |
| Guard unit tests | CheckList (Ribeiro et al. 2020): minimum-functionality tests (15 vs 50 blocks) and invariance tests ("dos tabletas" equals "2 tablets") | Pass or fail; deterministic |

## Why the guard and the judge both exist

The guard is a deterministic detector for one class of critical error: a number, unit, term or
identifier that changes. Learned metrics and LLM judges are known to miss exactly those (the ACES
challenge set: 68 accuracy phenomena, including number and unit errors, which metric families miss
in different ways). The guard is never replaced by a score.

The guard cannot see an omission or an addition unless it removes a number or a term. In interpreted
pediatric visits, omissions were 52% of errors, and 63% of all errors had potential clinical
consequences (Flores et al., Pediatrics 2003). The MQM judge exists to see those. It is a model, not
ground truth: its annotations are kept per sentence for a person to check, and it runs on a different
model from the translator.

## Found by these methods

- Clinic, first MQM run: "Suspenda el metformin" passed the guard, because the glossary accepts either
  language's form of a term in either language; the judge marked it as an untranslated term with
  consequences. "Me dio alergia" as "it gave me an allergy" was marked major, without consequence.
- Claims, first eval run: an amount kept in English digits inside a Spanish sentence was held as
  unreadable; the guard now reads a number with both marks correctly.

## Latest results (2026-11-30)

- `eval:amd`: people 16/16 recognized (95% CI 81-100%); false machine 0/16 (0-19%); false human 0/3
  (0-56%: three machines say little); unknown 0/19; wait p50 1386 ms, p95 1484 ms, max 1490 ms.
- `eval:agent 4`: 11 intake tests, 44/44 tries (95% CI 92-100%); pass^4 100%; 11/11 tests right on all
  four tries (74-100%). Eleven tests is a small sample: the interval says so.
- `eval:pack clinic`: 24/24 intact (86-100%); chrF mean 93.2; MQM 0 critical, 3 major, 2 minor.
- After glossary forms got a language (and the prompt and judge use them): clinic 24/24 (86-100%),
  MQM penalty 0.5 per sentence, no errors of consequence; claims 16/16 (81-100%), penalty 0.06. The
  first per-language run had failed claims at 14/16: the translator kept "deductible" in Spanish
  (caught by the guard), and the judge called "prima" a false friend until it was given the term base.
- `eval:call`: ALL PASS. Server time per sentence, end of speech to first translated audio: n 5,
  p50 1697 ms, p95 2914 ms, max 3093 ms. At the listener: one wait of 1458 ms; two turns began
  translating before the speaker finished (multi-sentence turns). Five sentences: a run, not a sample.
- `eval/metrics/learned.py` (COMET `Unbabel/wmt22-comet-da`, on the runs above): clinic mean 0.954,
  lowest 0.907 (en09); claims mean 0.947, lowest 0.868 (en07). chrF re-scored by sacreBLEU 2.6
  matches ours exactly on all 40 sentences (largest gap 0.0). COMET's lowest sentences are not the
  MQM judge's: the two disagree on which sentence is weakest, as metrics do, which is why both are
  kept and neither replaces the guard.

## Not measured yet, and how it would be

- **A human-rated eval.** The accepted standard for healthcare interpreting is human: ISO 21998:2020
  sets interpreter competences, and evaluation of machine translation for clinical use compares
  automatic metrics, MQM annotation and clinician review on the same output. The plan: a qualified
  interpreter annotates real calls with MQM, grading clinical consequence.
- **StreamLAAL.** The IWSLT simultaneous-translation latency metric, for comparing with published
  systems. Our interpreter is consecutive, a sentence at a time, so our per-sentence latency is the
  primary number; StreamLAAL would need word-level emission times across a whole stream. Latency
  metrics also disagree with each other (Polák et al. 2025), so any comparison names its metric.
- **MetricX.** Best in WMT25's reference-based results, but its checkpoints need more setup and
  memory than COMET; COMET is the learned metric used here.
- **Voice-agent simulation frameworks** (ServiceNow EVA, LiveKit Agent Simulations) for whole spoken
  conversations judged end to end. Our simulations check deterministic outcomes instead; a judge
  could pass a polished conversation that did the wrong thing.

## Sources

- MQM: [scoring models (arXiv 2405.16969)](https://arxiv.org/html/2405.16969v1), [W3C MQM terminology](https://www.w3.org/community/mqmcg/mqm-terminology/); Freitag et al., "Experts, Errors, and Context", TACL 2021
- Clinical errors: [Flores et al., Pediatrics 2003](https://read.qxmd.com/read/12509547/errors-in-medical-interpretation-and-their-potential-clinical-consequences-in-pediatric-encounters); [discharge instructions: metrics vs MQM vs clinicians](https://www.researchsquare.com/article/rs-10631294/v1)
- Learned metrics: [WMT25 metrics findings](https://aclanthology.org/2025.wmt-1.24.pdf), [MetricX-25](https://arxiv.org/pdf/2510.24707), [COMET pitfalls](https://arxiv.org/pdf/2408.15366), [ACES](https://arxiv.org/pdf/2401.16313.pdf), [WMT21 critical error detection](https://aclanthology.org/2021.wmt-1.97)
- Latency: [Better Late Than Never (arXiv 2509.17349)](https://arxiv.org/abs/2509.17349), [CMU IWSLT 2025](https://arxiv.org/pdf/2506.13143), [SimulEval](https://arxiv.org/pdf/2007.16193)
- Agents: [tau-bench](https://arxiv.org/pdf/2406.12045), [ServiceNow EVA](https://github.com/ServiceNow/eva), [LiveKit simulations](https://docs.livekit.io/testing/simulations/)
- Behavioral tests: [CheckList (ACL 2020)](https://aclanthology.org/2020.acl-main.442)
- Statistics: [Adding Error Bars to Evals](https://arxiv.org/abs/2411.00640), [small-sample critique](https://web3.arxiv.org/pdf/2503.01747)
- AMD: [Twilio AMD](https://www.twilio.com/docs/api/voice/answering-machine-detection)
- Interpreting standards: [ISO 21998:2020](https://www.iso.org/standard/72344.html)
