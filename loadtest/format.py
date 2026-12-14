"""Fail on incomplete k6 evidence, then render the measurement as Markdown."""

import argparse
import json
import math
from pathlib import Path
from typing import Any


def require(condition: bool, reason: str) -> None:
    if not condition:
        raise ValueError(reason)


def number(value: object) -> float:
    if type(value) not in (int, float) or not isinstance(value, (int, float)):
        raise ValueError("missing numeric metric")
    require(math.isfinite(value) and value >= 0, "invalid measurement")
    return value


def render(report: dict[str, Any]) -> str:
    require(
        report["scenario"] == "steady" and report["virtualUsers"] == 16
        and report["targetSeconds"] == 20 and report["mock"] is True and report["cache"] == "exact",
        "unexpected load profile",
    )
    elapsed = number(report["runDurationMs"])
    require(elapsed >= 19_900, "run stopped before the target duration")
    metrics = report["metrics"]
    requests = metrics["gateway_requests"]
    count = number(requests["count"])
    rate = number(requests["rate"])
    require(count >= 200 and count % 2 == 0, "insufficient or incomplete request pairs")
    require(math.isclose(rate, count * 1000 / elapsed, rel_tol=0.001), "inconsistent request rate")
    require(metrics["iterations"]["count"] * 2 == count, "incomplete iteration")
    for key in ("http_req_failed", "gateway_error_rate"):
        require(metrics[key]["rate"] == 0 and metrics[key]["passes"] == 0, key)
    require(metrics["gateway_error_rate"]["fails"] == count, "incorrect error sample count")
    require(metrics["checks"]["passes"] == count and metrics["checks"]["fails"] == 0, "response check failed")
    hits = metrics["gateway_hit_rate"]
    require(hits["rate"] == 0.5 and hits["passes"] == hits["fails"] == count // 2, "unexpected cache split")

    def stats(key: str) -> tuple[float, float, float]:
        trend = metrics[key]
        require(trend["count"] == count // 2, "missing samples for " + key)
        p50, p95, p99 = (number(trend[k]) for k in ("med", "p(95)", "p(99)"))
        require(p50 <= p95 <= p99 <= number(trend["max"]), "invalid percentile order")
        return p50, p95, p99

    overhead = stats("proxy_overhead_ms")
    hit = stats("hit_http_ms")
    miss = stats("miss_http_ms")
    require(hit[0] < miss[0], "cache-hit median must beat the mock miss median")
    output = [
        "## Measured gateway load",
        "",
        f"{count:,.0f} measured requests, **{rate:,.2f} requests/s**. "
        f"Observed hit rate {hits['rate']:.2%}, error rate {metrics['gateway_error_rate']['rate']:.2%}.",
        "",
        "| Measurement | Samples | p50 ms | p95 ms | p99 ms |",
        "|---|---:|---:|---:|---:|",
    ]
    for label, row in (("Proxy overhead on misses", overhead), ("HTTP cache hit", hit), ("HTTP cache miss", miss)):
        output.append(f"| {label} | {int(count // 2):,} | " + " | ".join(f"{v:.3f}" for v in row) + " |")
    output += [
        "",
        "16 closed-loop virtual users for 20 seconds, one exact repeat and one unique prompt per pair. "
        "The rate uses k6 elapsed time. Setup probes and priming are excluded from the request count. "
        "The server reports elapsed time minus provider work on each miss. HTTP durations are client measurements. "
        "The mock provider and constructed reuse ratio do not measure paid inference or production demand.",
    ]
    return "\n".join(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("summary", type=Path)
    print(render(json.loads(parser.parse_args().summary.read_bytes())))
