# ModelGate interview deep dive

For each scenario, trace the failure through the linked lines and predict the observable outcome before running the named proof. The integration and load checks use disposable fixtures through `./verify.sh`.

## 1. How can two replicas racing for one request credit admit only one caller?

Both present the same tenant ID even with different API keys. Redis executes one Lua script per admission. It reads Redis time, refills both balances, checks both constraints and writes both debits in one operation. With one request credit left, the second script sees the first debit. With insufficient TPM, the request credit stays intact. Splitting the read and write would let both callers spend the last credit.

Trace [apps/gateway/src/policy.ts:9–24](apps/gateway/src/policy.ts#L9-L24) and [apps/gateway/src/policy.ts:53–58](apps/gateway/src/policy.ts#L53-L58). The concurrent burst case in [tests/integration.mjs](tests/integration.mjs) checks both limits and the retry hint. It exercises the shared script through one gateway.

## 2. What survives if the process dies between provider output and settlement?

The tenant balance already includes the hold. A conditional SQL update and reservation insert commit together. A normal settlement deletes the hold and applies the refund using the deleted row. A repeated settlement finds no row, so it cannot refund twice. A hard crash before settlement leaves a durable hold requiring reconciliation. Blindly releasing old holds could restore spent credit. A paid stream interrupted after text conservatively charges the hold when cleanup runs.

Trace [apps/gateway/src/repository.ts:50–66](apps/gateway/src/repository.ts#L50-L66) and [apps/gateway/src/inference.ts:63–83](apps/gateway/src/inference.ts#L63-L83). [tests/budget-race.mjs](tests/budget-race.mjs) exercises concurrent reservations with two keys. A crash during settlement remains a separate fault-injection case.

## 3. What happens when a slow success arrives after other attempts have opened the circuit?

Suppose attempt A holds epoch zero. Three other failing attempts open the circuit and advance the epoch. A can still complete for its caller, but its stale ticket cannot reset the breaker. After the cooldown, synchronous acquisition gives one probe the slot on that process. A cancelled probe releases the slot. More gateway processes imply more possible probes.

Trace [apps/gateway/src/providers/breaker.ts:19–47](apps/gateway/src/providers/breaker.ts#L19-L47) and [apps/gateway/src/providers/index.ts:66–76](apps/gateway/src/providers/index.ts#L66-L76). The late-result test in [apps/gateway/test/providers.test.ts:67–92](apps/gateway/test/providers.test.ts#L67-L92) advances a controlled clock.

## 4. Why can the gateway retry a role-only SSE event but never retry after the first word?

A role-only prelude has exposed no answer. The first nonempty text commits the provider before the iterator yields. If the provider then cuts out, replaying on another model could splice contradictory answers into a single stream. The handler sends an interruption frame when possible and omits `[DONE]`. A client must check termination even when HTTP status is 200. The same commitment rule applies to buffered JSON.

Trace [apps/gateway/src/providers/index.ts:50–71](apps/gateway/src/providers/index.ts#L50-L71), [apps/gateway/src/providers/http.ts:89–110](apps/gateway/src/providers/http.ts#L89-L110) and [apps/gateway/src/server.ts:130–135](apps/gateway/src/server.ts#L130-L135). The role-prelude test in [apps/gateway/test/providers.test.ts:183–198](apps/gateway/test/providers.test.ts#L183-L198) checks both sides of the boundary.

## 5. Can an identical question return another tenant's answer or stale evidence?

The cache group includes tenant, model configuration, earlier turns, generation controls, collection and the ordered evidence. The exact key adds a hash of the final question. The gateway retrieves evidence before lookup, so a changed passage changes the key. Semantic lookup skips multi-turn and evidence-bearing input. Its cosine threshold still permits false positives within a tenant. A similarity score cannot establish equivalent intent.

Trace [apps/gateway/src/inference.ts:24–38](apps/gateway/src/inference.ts#L24-L38), [apps/gateway/src/policy.ts:40–45](apps/gateway/src/policy.ts#L40-L45) and [apps/gateway/src/policy.ts:59–73](apps/gateway/src/policy.ts#L59-L73). [apps/gateway/test/policy.test.ts:63–91](apps/gateway/test/policy.test.ts#L63-L91) varies the identity inputs. The live cache tests exercise separate tenants.

## 6. How does replacing a long document with a short one avoid stale chunks and mixed rankings?

An upsert keyed by part would leave the old tail searchable. The writer takes a transaction-scoped collection lock, deletes every part of each supplied source and inserts the replacement before commit. The lock also serializes first writes when there are no rows to lock. Ranking and joining both branches within one SQL statement gives readers one snapshot. A concurrent search can legitimately see the earlier committed version.

Trace [apps/rag-service/service.py:151–172](apps/rag-service/service.py#L151-L172) and [apps/rag-service/search.sql:1–32](apps/rag-service/search.sql#L1-L32). [evals/isolation.py](evals/isolation.py) overwrites a multi-chunk source and checks the resulting text under two tenants, two collections and both ranking modes.

## 7. How can an answer have perfect quote integrity and still be wrong?

The mock provider quotes the first passage. Even an irrelevant passage can be quoted verbatim. Citation accuracy also requires a gold source. Groundedness adds a matching support span. A gold document at rank five can yield full single-source Recall@5, reciprocal rank 0.2 and an incorrect top citation. Compare the per-question rows on the separate challenge set before attributing better answers to reciprocal rank fusion.

Trace [evals/run.py:99–133](evals/run.py#L99-L133) and [evals/run.py:194–208](evals/run.py#L194-L208). The [challenge questions](evals/challenge.json) test retrieval under harder wording. The scorer measures extractive support and cannot establish free-form generation quality.

## 8. Why could p99 proxy overhead stay low while users wait longer and the dashboard loses rows?

The gateway subtracts the time spent in provider iterator calls, including retries, from inference wall time. TTFT and end-to-end latency reveal slow provider starts. The miss overhead histogram excludes hits, and successful inference measurements miss failures. Analytics writes can be shed independently at 512 pending tasks. Check HTTP errors, `mg_logs_dropped_total` and the client duration distributions alongside overhead. The k6 driver waits for each response, so slower requests also reduce offered load.

Trace [apps/gateway/src/inference.ts:55–62](apps/gateway/src/inference.ts#L55-L62), [apps/gateway/src/inference.ts:86–97](apps/gateway/src/inference.ts#L86-L97) and [apps/gateway/src/repository.ts:67–80](apps/gateway/src/repository.ts#L67-L80). [loadtest/gateway.js:68–92](loadtest/gateway.js#L68-L92) deliberately pairs a repeat with a unique prompt. The measured hit rate verifies the workload mix.
