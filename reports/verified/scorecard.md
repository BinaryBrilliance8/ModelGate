# Retrieval scorecard

25 curated questions over 34 technical notes. Gate **passed**.

| Retriever | Recall@5 | MRR@5 | Grounded | Citation accuracy | Exact quote |
| --- | ---: | ---: | ---: | ---: | ---: |
| vector | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |
| hybrid | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 |

The golden gate checks both retrieval and evidence quality.
Recall is macro-averaged per question. Missing top-five hits contribute zero reciprocal rank.
Hybrid answers use the gateway mock. Vector answers quote the top passage as an extractive control.
Citation accuracy requires a relevant source ID. Grounding additionally requires an exact retrieved quote containing an expected supporting span.
These checks measure extractive evidence. Generative answer quality requires separate evaluation.

UTC run time 2026-12-14T18:10:25.135769+00:00.
