"""
Learned translation metrics on a pack eval's results (docs/evals.md).

WMT's metrics evaluations find reference-based learned metrics (MetricX, COMET) agree with human
judgments better than surface metrics, and better than LLM judges at the sentence level. They are
Python models, so this is a separate step run on the JSON that `pnpm eval:pack` saves:

    python -m venv .venv-metrics && .venv-metrics/Scripts/pip install -r eval/metrics/requirements.txt
    .venv-metrics/Scripts/python eval/metrics/learned.py eval/results/pack-clinic-<time>.json

It also re-scores chrF with sacreBLEU, to check the TypeScript chrF in packages/domain/src/evalStats.ts.
The first run downloads the COMET model (about 2.3 GB). MetricX is not included: its checkpoints need
the google-research/metricx code and much more memory; COMET is the practical learned metric here.
Scores are written next to the input as <name>.learned.json.
"""

import json
import sys
from pathlib import Path


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit("usage: learned.py eval/results/pack-<id>-<time>.json [comet model]")
    path = Path(sys.argv[1])
    model_name = sys.argv[2] if len(sys.argv) > 2 else "Unbabel/wmt22-comet-da"
    results = json.loads(path.read_text(encoding="utf-8"))
    rows = [r for r in results["report"] if r.get("translation") and r.get("reference")]
    if not rows:
        sys.exit("no sentences with a translation and a reference (run a newer eval:pack)")

    from sacrebleu.metrics import CHRF

    chrf = CHRF()
    sacre = [chrf.sentence_score(r["translation"], [r["reference"]]).score for r in rows]
    ours = [r["chrF"] for r in rows]
    largest_gap = max(abs(a - b) for a, b in zip(sacre, ours))

    from comet import download_model, load_from_checkpoint

    model = load_from_checkpoint(download_model(model_name))
    data = [{"src": r["source"], "mt": r["translation"], "ref": r["reference"]} for r in rows]
    out = model.predict(data, batch_size=8, gpus=0)

    per = [
        {"id": r["id"], "comet": round(float(s), 4), "chrF_sacrebleu": round(c, 2), "chrF_ours": round(o, 2)}
        for r, s, c, o in zip(rows, out.scores, sacre, ours)
    ]
    summary = {
        "comet_model": model_name,
        "comet_mean": round(float(out.system_score), 4),
        "chrF_sacrebleu_mean": round(sum(sacre) / len(sacre), 2),
        "chrF_largest_gap_vs_ours": round(largest_gap, 3),
        "sentences": len(rows),
    }
    target = path.with_suffix(".learned.json")
    target.write_text(json.dumps({"summary": summary, "sentences": per}, indent=2), encoding="utf-8")
    for p in sorted(per, key=lambda x: x["comet"])[:5]:
        print(f"lowest  {p['id']}  COMET {p['comet']:.3f}  chrF {p['chrF_sacrebleu']:.1f}")
    print(json.dumps(summary, indent=2))
    print(f"saved {target}")


if __name__ == "__main__":
    main()
