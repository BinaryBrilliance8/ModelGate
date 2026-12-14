# ModelGate design

ModelGate exposes one text chat API over two provider adapters. PostgreSQL owns durable tenant state, Redis arbitrates short-lived admission and FastAPI ranks evidence. The gateway can lose an analytics record without losing the corresponding budget debit.

## Request path and trust boundaries

```mermaid
flowchart LR
    Client[API client] -->|Bearer key| G[Express gateway]
    UI[Next.js dashboard] -->|Admin or tenant bearer| G
    G -->|Prisma| DB[(PostgreSQL)]
    G -->|Quota and cache| R[(Redis)]
    G -->|Internal bearer and tenant| F[FastAPI retrieval]
    F -->|pgvector and full text| DB
    G --> Router{Provider router}
    Router -->|Paid mode| OpenAI
    Router -->|Paid mode| Groq
    Router -->|Fixture mode| MockLLMProvider
    Grafana --> Prometheus
    Prometheus -->|Scrape metrics| G
```

[Compose](compose.yaml) binds public-facing ports to loopback. PostgreSQL, Redis and retrieval stay on the Compose network. The dashboard rewrites `/admin` and `/v1` to the gateway. Only the gateway checks the operator token and resolves tenant keys. Treat local credentials and anonymous Grafana access as development settings. Paid mode requires fixtures off, replacement secrets and at least one provider key. A second configured key enables paid failover.

The [HTTP boundary](apps/gateway/src/server.ts) accepts a strict text-only subset of chat completions. It limits JSON bodies to 64 KiB, rejects duplicate authorization headers and validates the final user turn. Issued tenant keys contain 32 random bytes. PostgreSQL stores a SHA-256 digest and a display prefix. Each request checks revocation. Already admitted streams continue after revocation. The internal retrieval credential can select a tenant, so keep it out of clients and isolate the service network.

```mermaid
sequenceDiagram
    participant C as Caller
    participant G as Gateway
    participant P as PostgreSQL
    participant R as Redis
    participant F as Retrieval
    participant U as Provider router
    C->>G: Chat request
    G->>P: Resolve active key and tenant
    opt Collection requested
        G->>R: Admit retrieval
        G->>F: Fetch up to five sources
    end
    G->>R: Admit request and token charge
    opt Eligible cache mode
        G->>R: Read exact entry
        opt Semantic candidate search
            G->>F: Embed query
            G->>R: Read recent candidates
        end
    end
    alt Cache hit
        G->>G: Reuse completion and skip provider
        opt Streaming client
            G-->>C: One SSE content delta
        end
    else Miss or bypass
        G->>P: Reserve budget
        G->>U: Start stream
        loop Text events
            U-->>G: Text
            opt Streaming client
                G-->>C: SSE delta
            end
        end
        G->>P: Settle hold
        opt Cacheable completion
            G->>R: Store result
        end
    end
    G-)P: Best-effort request log
    G-->>C: JSON response or terminal SSE frames
```

## Three independent controls

| Control | Rule | Trade-off |
|---|---|---|
| Process capacity | Up to 96 active `/v1` responses per process by default. Excess arrivals receive 503 with a one-second retry hint. | Bounds concurrent HTTP work. Slow clients occupy slots and can crowd out other tenants. |
| [Tenant quota](apps/gateway/src/policy.ts) | One Redis Lua call reads server time, refills both buckets, and atomically spends one request plus the estimated prompt and maximum output tokens. A collection query first consumes a separate retrieval request. | A local counter would avoid a network trip but multiply the allowance across replicas. Shared Redis serializes operations on a hot key. Admission errors fail closed. |
| [Tenant budget](apps/gateway/src/repository.ts) | Before a miss or bypass reaches a provider, one SQL statement conditionally increases `spentMicros` and inserts a reservation. Settlement deletes the reservation and refunds unused capacity in one statement. | Two durable writes per generation serialize on the tenant row. The provider call holds no open database transaction. Cache hits skip the reservation. |

Each bucket has a one-minute burst capacity. For elapsed seconds `dt` the new balance is `min(capacity, old + dt × capacity / 60)`. Insufficient credit leaves both balances untouched. The retry hint rounds the longer refill delay up to whole seconds. A charge above total TPM capacity always fails until the request shrinks or the quota changes. Admitted requests retain their quota charge even on cache hits and upstream failures. A Redis restart resets this short-term state.

The [cost estimate](apps/gateway/src/inference.ts) counts UTF-8 prompt and role bytes, framing and retrieved evidence. The hold uses the more expensive configured input and output rates separately. Prices in USD per million tokens produce microdollars when multiplied by tokens. Successful requests prefer reported usage and cap the debit at the hold. Missing usage falls back to estimates. An interrupted paid stream retains the full hold after first text. A failure before text releases it when settlement succeeds.

These accounting rules enforce a local allowance. Retries, missing upstream usage, underestimated prices and partial streams can make the supplier invoice differ. A crash can strand a hold. Inspect aged reservations and reconcile with upstream records before releasing credit. Automatic expiry could refund already consumed work.

## Streaming and failure handling

Both wire formats consume the same [upstream event iterator](apps/gateway/src/providers/index.ts). The JSON path accumulates the answer. SSE emits text incrementally and waits for socket drain under backpressure. The first nonempty text locks in the route for both paths. A role-only event can still be retried. After text, a failed stream ends with an error frame if writable, without a success marker or a second provider's text.

| Gateway default | Rationale and cost |
|---|---|
| 3.5 s to first text per attempt, 30 s router lifetime | Bounds a stalled route. A slow but working model can trigger avoidable fallback. The HTTP handler also supplies a 45 s cancellation signal. |
| One retry per available route, full jitter from 0 to 30 ms on the first retry | Absorbs a transient failure. Two providers allow up to four attempts, subject to deadlines and circuit state. Retry delay caps grow exponentially if more retries are configured in the router. |
| Three failed attempts to open, 6 s cooldown, one half-open probe | A single request can contribute two failures. A lower threshold rejects isolated glitches sooner. A longer cooldown delays recovery. Each process keeps independent circuits, so probes multiply with replica count. |

The [breaker](apps/gateway/src/providers/breaker.ts) attaches an epoch to each admission. Opening the circuit invalidates prior tickets. A late success cannot close a newer circuit. Cancellations and rejected client input are neutral. A successful probe resets failures, a failed probe reopens the circuit, and a cancelled probe frees the slot.

## Exact and approximate reuse

The default is exact reuse at temperature zero. The key covers tenant, mock mode, both model names, route, chat history, generation settings, collection and retrieved evidence, then hashes the final user message separately. A different response format can reuse the same content. Retrieval precedes lookup so changed evidence invalidates reuse at the cost of another search.

`X-Cache-Mode: semantic` adds a cosine comparison after an exact miss for a single turn without retrieved evidence. It scans up to 32 recent entries in that scope with a default minimum score of 0.97. Only semantic writes populate this list. The five-minute expiry applies to individual entries even when new writes extend the list lifetime. Fallback, truncated, filtered and serialized results over 64 KiB skip storage.

Feature hashing is cheap and repeatable on CPU. Collisions and vocabulary normalization can equate distinct questions. Keep exact mode for sensitive distinctions and use `off` for content that must stay out of Redis. Concurrent misses can duplicate work. Cache read and write failures degrade to uncached inference when admission succeeds.

## Retrieval and evaluation

[Ingestion](apps/rag-service/service.py) splits documents into 96-unit windows with 20 units of overlap, splitting long words at 128 characters. It computes embeddings before acquiring a transaction-scoped collection lock. Within the transaction it deletes all previous chunks for submitted source IDs and inserts the replacements. The lock covers the first insert into an empty collection and trades concurrent writes for coherent replacements.

[Search](apps/rag-service/search.sql) ranks chunks in a single PostgreSQL snapshot. Both lists are tenant- and collection-scoped.

1. The vector baseline ranks exact pgvector cosine distances over 768-dimensional, normalized signed hashes of unigrams and bigrams. A small alias table handles selected synonyms.
2. The lexical branch uses an English, title-weighted `tsvector`, a GIN index and `ts_rank_cd` cover density. It can rescue an exact term diluted by the vector representation.
3. Hybrid search takes up to 100 candidates per branch. A chunk earns `1 / (60 + rank)` per list where it appears. Sum the votes, choose each source's best chunk, then return up to five sources to the gateway. Source ID and chunk number break ties.

Reciprocal rank fusion avoids calibrating unrelated raw scores. It adds a lexical query and loses information about score gaps. Duplicate chunks can consume candidate slots before source deduplication. Evidence is labeled untrusted in the system message. A model can still follow misleading text, so do not grant retrieved documents authority to trigger actions.

[The evaluator](evals/run.py) runs both modes on the same questions. Macro Recall@5 averages the fraction of gold sources retrieved per question. MRR averages reciprocal first relevant rank with zero for a miss. The 25-question gate requires both modes to reach 0.80 recall, 0.65 MRR, 0.55 citation accuracy, 0.55 groundedness and 1.00 quote integrity. The ten-question diagnostic gates only quote integrity. A relevant citation, a verbatim passage and an expected span establish extractive support. Free-form factual accuracy needs a separate evaluation.

## Measurement and capacity

[Metrics](apps/gateway/src/metrics.ts) separate HTTP status counts from successful inference measurements. TTFT runs from inference entry through first usable text. Proxy overhead subtracts time awaiting provider iterator steps, including retries, from inference duration. It includes database work, retrieval and SSE backpressure and excludes final response serialization. The overhead histogram excludes hits. The admin view reads up to 1,000 recent logs. Analytics can be dropped at 512 pending writes or on database errors. Monitor `mg_logs_dropped_total`.

[The k6 workload](loadtest/gateway.js) uses 16 closed-loop clients for 20 seconds. Each pair contains one unique prompt and one repeat. This controls the hit ratio at 50% and exposes the miss overhead distribution. It cannot establish organic cache reuse, maximum sustainable RPS or paid-provider latency.

### What breaks first at 10× load

These are capacity hypotheses. For fixed mean service time, ten times the arrival rate requires roughly ten times the concurrency. The order depends on request mix.

| Workload | First pressure to test | Next change and cost |
|---|---|---|
| Slow generations | When arrival rate × mean response seconds exceeds 96, one process has insufficient slots. Check 503s, TTFT and disconnects. | Replicate gateways within the provider allowance. Cap aggregate PostgreSQL connections and expect more breaker probes. |
| One tenant, mostly misses | Check lock waits on the tenant row and wait time in the 12-connection gateway pool. | Move analytics to a separate pool first. Partition a tenant allowance into bounded allocations only if lock waits persist. Unused allocations strand capacity. |
| Growing retrieval corpus | Exact cosine ranking scans eligible chunks. Check query plans and the six-connection retrieval pool. | Partition large collections and compare approximate search against exact Recall@5 before switching. Approximate indexes add memory and can miss filtered candidates. |
| Many distinct prompts | Compose shares 192 MiB of Redis memory with `noeviction`. At capacity, cache pressure can prevent quota writes and block inference. | Split quota and cache instances. Permit cache eviction while protecting counters. The split adds operational cost. |

At 100×, re-test with a fixed arrival rate and explicit overload targets. A closed-loop driver slows down when the service stalls and can hide queues. Check per-tenant fairness, recovery after provider outages and aged reservations before raising concurrency limits.
