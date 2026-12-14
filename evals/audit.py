"""Recompute both scorecards from archived rankings using only the standard library.

Exact quote checks require the live eval because raw answers are deliberately absent.
"""

import argparse
import hashlib
import json
import math
from pathlib import Path
from statistics import fmean
from typing import TypedDict

ROOT = Path(__file__).resolve().parent


class Case(TypedDict):
    question: str
    relevant: list[str]
    retrieved: list[str]
    citation: str
    citation_accuracy: bool
    groundedness: bool
    quote_integrity: bool
    recall_at_5: float
    reciprocal_rank: float


def require(ok: bool, label: str) -> None:
    if not ok:
        raise ValueError(label)


def case(row: Case, question: str, relevant: list[str], docs: set[str]) -> None:
    require(
        row["question"] == question and row["relevant"] == relevant,
        "changed gold labels",
    )
    hits = row["retrieved"]
    require(len(hits) == len(set(hits)) == 5 and set(hits) <= docs, "invalid ranking")
    matched = [i + 1 for i, key in enumerate(hits) if key in relevant]
    require(row["recall_at_5"] == len(matched) / len(relevant), "incorrect recall")
    require(
        row["reciprocal_rank"] == (1 / matched[0] if matched else 0), "incorrect rank"
    )
    cited = row["citation"]
    require(row["quote_integrity"] is True and cited == hits[0], "untraceable quote")
    require(row["citation_accuracy"] is (cited in relevant), "incorrect citation")
    # Bundled notes are all shorter than the chunk window and contain their answer spans.
    require(row["groundedness"] is row["citation_accuracy"], "inconsistent grounding")


def audit(path: Path) -> None:
    obj = json.loads(path.read_bytes())
    require(
        obj["dataset"] in {"golden", "challenge"} and obj["status"] == "passed",
        "invalid run",
    )
    filename = obj["dataset"] + ".json"
    for item in ("run.py", "documents.json", filename):
        actual = hashlib.sha256((ROOT / item).read_bytes()).hexdigest()
        require(actual == obj["source_sha256"][item], "digest mismatch " + item)
    docs = {d["id"] for d in json.loads((ROOT / "documents.json").read_bytes())}
    questions = json.loads((ROOT / filename).read_bytes())
    require(
        len(docs) == obj["documents"] and len(questions) == obj["questions"],
        "invalid run size",
    )
    for mode in ("vector", "hybrid"):
        rows: list[Case] = obj["cases"][mode]
        for row, q in zip(rows, questions, strict=True):
            case(row, q["question"], q["relevant"], docs)
        scores = {
            "recall_at_5": fmean(r["recall_at_5"] for r in rows),
            "mrr": fmean(r["reciprocal_rank"] for r in rows),
            "citation_accuracy": fmean(r["citation_accuracy"] for r in rows),
            "quote_integrity": fmean(r["quote_integrity"] for r in rows),
            "groundedness": fmean(r["groundedness"] for r in rows),
        }
        for metric, expected in scores.items():
            require(
                math.isclose(expected, obj[mode][metric]), f"{mode} {metric} changed"
            )
            require(
                expected >= obj["minimum"].get(metric, 0),
                f"{mode} {metric} below threshold",
            )
    print(
        f"Checked {path} against {len(questions)} questions and {len(docs)} source IDs."
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("reports", type=Path, nargs="+")
    for file in cli.parse_args().reports:
        audit(file)
