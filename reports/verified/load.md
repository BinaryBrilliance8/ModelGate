## Measured gateway load

4,844 measured requests, **239.94 requests/s**. Observed hit rate 50.00%, error rate 0.00%.

| Measurement | Samples | p50 ms | p95 ms | p99 ms |
|---|---:|---:|---:|---:|
| Proxy overhead on misses | 2,422 | 20.495 | 98.842 | 138.009 |
| HTTP cache hit | 2,422 | 10.301 | 40.080 | 87.741 |
| HTTP cache miss | 2,422 | 107.022 | 190.723 | 227.626 |

16 closed-loop virtual users for 20 seconds, one exact repeat and one unique prompt per pair. The rate uses k6 elapsed time. Setup probes and priming are excluded from the request count. The server reports elapsed time minus provider work on each miss. HTTP durations are client measurements. The mock provider and constructed reuse ratio do not measure paid inference or production demand.
