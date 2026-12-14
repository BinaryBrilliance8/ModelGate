-- Exact cosine per tenant and collection. Both branches share one snapshot.
WITH semantic AS (
 SELECT source_id,part,
   1 - (features <=> %(embedding)s::vector) AS similarity,
   row_number() OVER (ORDER BY features <=> %(embedding)s::vector, source_id,part) AS pos
 FROM mg_rag.chunks
 WHERE tenant_id=%(tenant)s AND collection_id=%(collection)s
 ORDER BY pos LIMIT 100
), keywords AS (
 SELECT websearch_to_tsquery('english', %(terms)s) AS query
), lexical AS (
 SELECT source_id,part,
   row_number() OVER (ORDER BY ts_rank_cd(document,query) DESC,source_id,part) AS pos
 FROM mg_rag.chunks CROSS JOIN keywords
 WHERE %(hybrid)s AND tenant_id=%(tenant)s AND collection_id=%(collection)s
   AND document @@ query
 ORDER BY pos LIMIT 100
), votes AS (
 SELECT source_id,part, CASE WHEN %(hybrid)s THEN 1.0/(60+pos) ELSE similarity END AS score
 FROM semantic
 UNION ALL
 SELECT source_id,part,1.0/(60+pos) FROM lexical
), ranked AS (
 SELECT source_id,part,sum(score)::double precision AS score FROM votes GROUP BY source_id,part
), best AS (
 SELECT DISTINCT ON (source_id) source_id,part,score FROM ranked
 ORDER BY source_id,score DESC,part
)
SELECT c.source_id AS id,c.title,c.body AS text,b.score,c.part AS chunk
FROM best b JOIN mg_rag.chunks c USING (source_id,part)
WHERE c.tenant_id=%(tenant)s AND c.collection_id=%(collection)s
ORDER BY b.score DESC,c.source_id,c.part LIMIT %(k)s;
