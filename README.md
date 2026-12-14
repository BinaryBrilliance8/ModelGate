# ModelGate

A multi-tenant inference gateway with text chat completions, server-sent events, provider failover, metered admission, tenant-scoped caching and evaluated retrieval. The local system sends no paid traffic. It runs PostgreSQL with pgvector, Redis, an Express gateway, FastAPI retrieval, a Next.js console, Prometheus and Grafana.

## Run the stack

Use Docker with Compose v2. Public demo credentials in [fixtures.sh](fixtures.sh) are for loopback development. Start in a clean shell.

```bash
source ./fixtures.sh
docker compose up -d --build --wait
curl -iN "$BASE_URL/v1/chat/completions" \
  -H "Authorization: Bearer $DEMO_API_KEY" -H 'Content-Type: application/json' \
  -H 'X-Cache-Mode: exact' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Explain a lease"}],"stream":true,"temperature":0}'
```

Repeat to see a cache hit. Use `X-Cache-Mode: semantic` for opt-in similarity reuse or `off` to bypass it. [Console](http://127.0.0.1:3088) takes the fixture ADMIN_TOKEN for key management and a tenant key for chat. [Grafana](http://127.0.0.1:3008) and [Prometheus](http://127.0.0.1:9098) read the [gateway metrics](http://127.0.0.1:8088/metrics). The console reads the evaluation report once generated.

```bash
docker compose exec -T -e MOCK_LLM=true -e EVAL_API_KEY="$EVAL_API_KEY" -e EVAL_TENANT_ID=eval-local rag-service \
  python evals/run.py --url http://127.0.0.1:8000 --gateway-url http://gateway:8080 --output /reports
docker compose down
```

The eval loader indexes the included technical notes in `technical-v1`. Use `EVAL_API_KEY` and set `rag_collection_id` to that collection. Direct retrieval and ingestion are internal network endpoints. See [evals/run.py](evals/run.py) for signed service requests.

## Reproduce the evidence

With the ports free, Bash, Node 24, Python 3.14 and Compose v2, run `bash verify.sh`. It creates an isolated Compose project, requires seven healthy services, evaluates two question sets, tests SSE over TCP, quotas, provider failure, cache behavior, key revocation, the dashboard proxy and conflicting budget reservations. It runs k6, checks monitoring and repeats the HTTP tests against warm state. Teardown removes the proof project's volumes. Results go to `reports/local/`.

The checked-in [Docker run](https://github.com/BinaryBrilliance8/ModelGate/actions/runs/49356255321) used a GitHub-hosted Ubuntu runner at revision `5d4c3c9`. No Docker daemon was available on the development Mac. The upstream was the deterministic local adapter with a 75 ms configured initial delay. These are observations from one run.

## Measured gateway load

4,844 measured requests, **239.94 requests/s**. Observed hit rate 50.00%, error rate 0.00%.

| Measurement | Samples | p50 ms | p95 ms | p99 ms |
|---|---:|---:|---:|---:|
| Proxy overhead on misses | 2,422 | 20.495 | 98.842 | 138.009 |
| HTTP cache hit | 2,422 | 10.301 | 40.080 | 87.741 |
| HTTP cache miss | 2,422 | 107.022 | 190.723 | 227.626 |

16 closed-loop virtual users for 20 seconds, one exact repeat and one unique prompt per pair. The rate uses k6 elapsed time. Setup probes and priming are excluded from the request count. The server reports elapsed time minus provider work on each miss. HTTP durations are client measurements. The mock provider and constructed reuse ratio do not measure paid inference or production demand.

To repeat just the load measurement with the running fixture stack, use these commands.

```bash
mkdir -p reports/local
docker compose --profile proof run --no-deps --rm --user "$(id -u):$(id -g)" load
python3 loadtest/format.py reports/local/load.json
```

The [HTTP checks](reports/verified/integration.txt) measured median exact miss/hit of 85.96/3.71 ms and semantic miss/hit of 98.31/10.20 ms in small sequential probes. They are separate from the [raw k6 run](reports/verified/load.json). No saturation search was performed.

## Retrieval results

| Evaluation | Method | Recall@5 | MRR@5 | Relevant citation |
|---|---|---:|---:|---:|
| [25 golden questions](reports/verified/scorecard.md) | vector | 1.000 | 1.000 | 1.000 |
| Golden | hybrid | 1.000 | 1.000 | 1.000 |
| [10 challenge questions](reports/verified/challenge/scorecard.md) | vector | 0.600 | 0.278 | 0.100 |
| Challenge | hybrid | 0.700 | 0.420 | 0.200 |

Run `python3 evals/audit.py reports/verified/scorecard.json reports/verified/challenge/scorecard.json` to check the evidence offline. The golden set saturates. The challenge exposes poor first-result selection despite improved top-five recall. Vectors are deterministic feature hashes with vocabulary normalization. PostgreSQL full-text rank and cosine rank combine via reciprocal rank fusion. The citation checks evaluate extractive quotes, with no learned model or general factuality claim.

## Operating limits

For a live provider, start with fresh volumes, disable both MOCK_LLM and ENABLE_FIXTURES, replace ADMIN_TOKEN and INTERNAL_TOKEN, set OPENAI_API_KEY and/or GROQ_API_KEY, model IDs and current per-million prices. Issue a key for tenant `default`. Use a secret store and private network. Do not expose the demo stack publicly. The gateway accepts a text-only subset of chat completions. Breakers are per replica. An interrupted paid request can require reconciling a durable hold. The estimated spend is admission control, with no billing guarantee. Live provider calls were not exercised.

Read [architecture and scaling](DESIGN.md) and [eight code-level failure cases](INTERVIEW_DEEP_DIVE.md) before operating it.
