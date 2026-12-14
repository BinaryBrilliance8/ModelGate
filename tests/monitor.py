"""Exercise the loopback Compose monitoring stack after successful traffic."""

import json
import math
from pathlib import Path
from time import monotonic, sleep
from urllib.parse import urlencode
from urllib.request import ProxyHandler, build_opener

PROMETHEUS = "http://127.0.0.1:9098"
GRAFANA = "http://127.0.0.1:3008"
BOARD = Path(__file__).resolve().parents[1] / "infra/dashboards/modelgate.json"
HTTP = build_opener(ProxyHandler({}))


def read(url: str) -> dict[str, object]:
    with HTTP.open(url, timeout=3) as response:
        return mapping(json.load(response))


def mapping(value: object) -> dict[str, object]:
    if not isinstance(value, dict):
        raise TypeError("Expected a JSON object")
    return value


def sequence(value: object) -> list[object]:
    if not isinstance(value, list):
        raise TypeError("Expected a JSON array")
    return value


def targets(board: dict[str, object]) -> dict[str, list[str]]:
    result: dict[str, list[str]] = {}
    for raw_panel in sequence(board["panels"]):
        panel = mapping(raw_panel)
        if mapping(panel["datasource"])["uid"] != "modelgate":
            raise ValueError("Incorrect dashboard data source")
        title = str(panel["title"])
        expressions = [
            str(mapping(item)["expr"]) for item in sequence(panel["targets"])
        ]
        if not expressions or title in result:
            raise ValueError("Missing panel query or duplicate title")
        result[title] = expressions
    return result


def query(expr: str) -> list[object]:
    url = PROMETHEUS + "/api/v1/query?" + urlencode({"query": expr})
    data = read(url)
    if data.get("status") != "success":
        raise RuntimeError("Prometheus query failed")
    return sequence(mapping(data["data"])["result"])


def positive(expr: str) -> float:
    samples = query(expr)
    if not samples:
        raise RuntimeError("No samples for " + expr)
    value = float(str(sequence(mapping(samples[0])["value"])[1]))
    if not math.isfinite(value) or value <= 0:
        raise RuntimeError("No positive samples for " + expr)
    return value


def verify() -> dict[str, object]:
    positive('sum(up{job="modelgate"})')
    requests = positive('sum(mg_requests_total{job="modelgate",status="200"})')
    samples = positive('sum(mg_proxy_overhead_seconds_count{job="modelgate"})')
    ttft = positive('sum(mg_ttft_seconds_count{job="modelgate"})')
    datasource = read(GRAFANA + "/api/datasources/uid/modelgate")
    if (
        datasource["type"] != "prometheus"
        or str(datasource["url"]).rstrip("/") != "http://prometheus:9090"
    ):
        raise ValueError("Grafana is pointing to the wrong Prometheus service")
    expected = targets(mapping(json.loads(BOARD.read_bytes())))
    actual = targets(
        mapping(read(GRAFANA + "/api/dashboards/uid/modelgate")["dashboard"])
    )
    if len(expected) != 10 or actual != expected:
        raise RuntimeError("Grafana's provisioned panels differ from source")
    expressions = {expr for series in actual.values() for expr in series}
    for expr in sorted(expressions):
        # A recently idle rate window can legitimately be empty.
        query(expr)
    return {
        "status": "passed",
        "http_200": requests,
        "overhead_samples": samples,
        "ttft_samples": ttft,
        "grafana_panels": len(actual),
        "promql_queries": len(expressions),
    }


def main() -> None:
    deadline = monotonic() + 60
    while True:
        try:
            print(json.dumps(verify(), sort_keys=True))
            return
        except (OSError, ValueError, TypeError, RuntimeError, KeyError, IndexError):
            if monotonic() >= deadline:
                raise
            sleep(2)


if __name__ == "__main__":
    main()
