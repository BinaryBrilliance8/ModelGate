# Retrieval challenge · diagnostic only

10 curated questions over 34 technical notes. Gate **passed**.

| Retriever | Recall@5 | MRR@5 | Grounded | Citation accuracy | Exact quote |
| --- | ---: | ---: | ---: | ---: | ---: |
| vector | 0.600 | 0.278 | 0.100 | 0.100 | 1.000 |
| hybrid | 0.700 | 0.420 | 0.200 | 0.200 | 1.000 |

The challenge checks complete evidence quotes only. No quality threshold is applied.
Recall is macro-averaged per question. Missing top-five hits contribute zero reciprocal rank.
Hybrid answers use the gateway mock. Vector answers quote the top passage as an extractive control.
Citation accuracy requires a relevant source ID. Grounding additionally requires an exact retrieved quote containing an expected supporting span.
These checks measure extractive evidence. Generative answer quality requires separate evaluation.

UTC run time 2026-12-14T18:10:27.104910+00:00.
