"""Evaluate retrieval against PostgreSQL and verify extractive evidence.
The optional gateway mode must only target a disposable mock stack.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
from datetime import UTC, datetime
from pathlib import Path
from statistics import fmean
from typing import Literal

import httpx
from pydantic import BaseModel, Field, TypeAdapter

ROOT = Path(__file__).resolve().parent
COLLECTION = "technical-v1"
# Explicit minimum quality contracts, independent of which retrieval mode wins.
MINIMUM = {
    "recall_at_5": 0.80,
    "mrr": 0.65,
    "citation_accuracy": 0.55,
    "groundedness": 0.55,
    "quote_integrity": 1.0,
}


class Document(BaseModel):
    id: str
    title: str
    text: str


class Question(BaseModel):
    question: str
    relevant: list[str] = Field(min_length=1)
    support: list[str] = Field(min_length=1)


class Response(BaseModel):
    results: list[Document] = Field(min_length=1, max_length=5)


class Message(BaseModel):
    content: str


class Choice(BaseModel):
    message: Message


class Completion(BaseModel):
    choices: list[Choice] = Field(min_length=1)


class Row(BaseModel):
    question: str
    retrieved: list[str]
    relevant: list[str]
    recall_at_5: float
    reciprocal_rank: float
    citation: str
    quote_integrity: bool
    citation_accuracy: bool
    groundedness: bool


def corpus(challenge: bool = False) -> tuple[list[Document], list[Question]]:
    docs = TypeAdapter(list[Document]).validate_json(
        (ROOT / "documents.json").read_bytes()
    )
    items = TypeAdapter(list[Question]).validate_json(
        (ROOT / ("challenge.json" if challenge else "golden.json")).read_bytes()
    )
    count = 10 if challenge else 25
    titles = {d.id: d for d in docs}
    if (
        len(titles) != len(docs)
        or len(items) != count
        or len({q.question for q in items}) != count
    ):
        raise ValueError("invalid evaluation set")
    for item in items:
        if not set(item.relevant) <= set(titles):
            raise ValueError("unknown gold document")
        for key in item.relevant:
            if not any(
                term.casefold() in titles[key].text.casefold() for term in item.support
            ):
                raise ValueError(f"missing expected answer span: {key}")
    return docs, items


def grade(item: Question, hits: list[Document], answer: str) -> Row:
    top = [doc.id for doc in hits[:5]]
    if len(set(top)) != len(top):
        raise ValueError("duplicate returned document")
    targets = set(item.relevant)
    rank = next((i for i, key in enumerate(top, 1) if key in targets), None)
    matched = re.fullmatch(r"\[([A-Za-z0-9_:-]+)\] (.+)", answer, re.DOTALL)
    source, quote = (matched.group(1), matched.group(2)) if matched else ("", "")
    integrity = any(doc.id == source and doc.text == quote for doc in hits[:5])
    cited = source in targets and source in top
    supported = (
        integrity
        and cited
        and any(t.casefold() in quote.casefold() for t in item.support)
    )
    return Row(
        question=item.question,
        retrieved=top,
        relevant=item.relevant,
        recall_at_5=len(set(top) & targets) / len(targets),
        reciprocal_rank=1.0 / rank if rank is not None else 0.0,
        citation=source,
        quote_integrity=integrity,
        citation_accuracy=cited,
        groundedness=supported,
    )


def aggregate(rows: list[Row]) -> dict[str, float]:
    return {
        "recall_at_5": fmean(r.recall_at_5 for r in rows),
        "mrr": fmean(r.reciprocal_rank for r in rows),
        "quote_integrity": fmean(r.quote_integrity for r in rows),
        "citation_accuracy": fmean(r.citation_accuracy for r in rows),
        "groundedness": fmean(r.groundedness for r in rows),
    }


def ranking(
    client: httpx.Client,
    base: str,
    headers: dict[str, str],
    item: Question,
    mode: Literal["vector", "hybrid"],
) -> list[Document]:
    reply = client.post(
        base + "/retrieve",
        headers=headers,
        json={
            "collection_id": COLLECTION,
            "query": item.question,
            "mode": mode,
            "k": 5,
        },
    )
    reply.raise_for_status()
    return Response.model_validate_json(reply.content).results


def gateway_answer(client: httpx.Client, base: str, item: Question) -> str:
    response = client.post(
        base + "/v1/chat/completions",
        headers={"Authorization": "Bearer " + os.environ["EVAL_API_KEY"]},
        json={
            "model": "auto",
            "stream": False,
            "max_tokens": 2048,
            "temperature": 0,
            "messages": [{"role": "user", "content": item.question}],
            "rag_collection_id": COLLECTION,
        },
    )
    response.raise_for_status()
    return Completion.model_validate_json(response.content).choices[0].message.content


def run(base: str, output: Path, gateway: str | None, challenge: bool = False) -> bool:
    if gateway and os.getenv("MOCK_LLM") != "true":
        raise RuntimeError("gateway evaluation requires MOCK_LLM=true")
    docs, questions = corpus(challenge)
    minimum = {"quote_integrity": 1.0} if challenge else MINIMUM
    headers = {
        "Authorization": "Bearer " + os.environ["INTERNAL_TOKEN"],
        "X-Tenant-Id": os.getenv("EVAL_TENANT_ID", "eval-local"),
    }
    groups: dict[str, list[Row]] = {"vector": [], "hybrid": []}
    with httpx.Client(timeout=30, trust_env=False) as client:
        reply = client.post(
            base + "/ingest",
            headers=headers,
            json={
                "collection_id": COLLECTION,
                "documents": [d.model_dump() for d in docs],
            },
        )
        reply.raise_for_status()
        for item in questions:
            for mode in ("vector", "hybrid"):
                hits = ranking(client, base, headers, item, mode)
                best = hits[0]
                answer = (
                    gateway_answer(client, gateway, item)
                    if gateway and mode == "hybrid"
                    else f"[{best.id}] {best.text}"
                )
                groups[mode].append(grade(item, hits, answer))
    scores = {mode: aggregate(rows) for mode, rows in groups.items()}
    failures = [
        f"{mode}.{metric}"
        for mode, values in scores.items()
        for metric, bound in minimum.items()
        if values[metric] < bound
    ]
    status = "failed" if failures else "passed"
    generated = datetime.now(UTC).isoformat()
    kind = "gateway mock" if gateway else "extractive baseline"
    report = {
        "status": status,
        "questions": len(questions),
        "documents": len(docs),
        "collection_id": COLLECTION,
        "generated_at": generated,
        "hybrid_answer": kind,
        "vector_answer": "extractive baseline",
        "minimum": minimum,
        "dataset": "challenge" if challenge else "golden",
        "failed_metrics": failures,
        "source_sha256": {
            name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
            for name in (
                "run.py",
                "documents.json",
                "challenge.json" if challenge else "golden.json",
            )
        },
        **scores,
        "cases": {
            mode: [r.model_dump() for r in rows] for mode, rows in groups.items()
        },
    }
    lines = [
        "# Retrieval challenge · diagnostic only"
        if challenge
        else "# Retrieval scorecard",
        "",
        f"{len(questions)} curated questions over {len(docs)} technical notes. Gate **{status}**.",
        "",
        "| Retriever | Recall@5 | MRR@5 | Grounded | Citation accuracy | Exact quote |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for mode, v in scores.items():
        lines.append(
            f"| {mode} | {v['recall_at_5']:.3f} | {v['mrr']:.3f} | {v['groundedness']:.3f} | "
            f"{v['citation_accuracy']:.3f} | {v['quote_integrity']:.3f} |"
        )
    lines.extend(
        [
            "",
            "The challenge checks complete evidence quotes only. No quality threshold is applied."
            if challenge
            else "The golden gate checks both retrieval and evidence quality.",
            "Recall is macro-averaged per question. Missing top-five hits contribute zero reciprocal rank.",
            f"Hybrid answers use the {kind}. Vector answers quote the top passage as an extractive control.",
            "Citation accuracy requires a relevant source ID. Grounding additionally requires an exact retrieved quote containing an expected supporting span.",
            "These checks measure extractive evidence. Generative answer quality requires separate evaluation.",
            "",
            f"UTC run time {generated}.",
        ]
    )
    if failures:
        lines.extend(["", "Below threshold — " + ", ".join(failures)])
    output.mkdir(parents=True, exist_ok=True)
    for suffix, content in [
        ("md", "\n".join(lines)),
        ("json", json.dumps(report, indent=2)),
    ]:
        tmp = output / f".scorecard-{os.getpid()}.{suffix}"
        tmp.write_text(content + "\n")
        tmp.replace(output / f"scorecard.{suffix}")
    print("\n".join(lines))
    return not failures


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8000")
    parser.add_argument("--output", type=Path, default=Path("reports/local"))
    parser.add_argument(
        "--gateway-url", help="Test hybrid context via a mock ModelGate instance"
    )
    parser.add_argument(
        "--challenge",
        action="store_true",
        help="Use the separate ten-question diagnostic dataset and a separate output directory",
    )
    args = parser.parse_args()
    raise SystemExit(
        0
        if run(args.url.rstrip("/"), args.output, args.gateway_url, args.challenge)
        else 1
    )
