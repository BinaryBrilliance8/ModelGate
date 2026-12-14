CREATE EXTENSION IF NOT EXISTS vector;
CREATE SCHEMA IF NOT EXISTS mg_rag;
CREATE TABLE IF NOT EXISTS mg_rag.chunks (
 tenant_id text NOT NULL,
 collection_id text NOT NULL,
 source_id text NOT NULL,
 part integer NOT NULL CHECK (part >= 0),
 title text NOT NULL,
 body text NOT NULL,
 features vector(768) NOT NULL,
 document tsvector GENERATED ALWAYS AS (
   setweight(to_tsvector('english'::regconfig,title),'A') ||
   setweight(to_tsvector('english'::regconfig,body),'B')
 ) STORED,
 PRIMARY KEY (tenant_id,collection_id,source_id,part)
);
CREATE INDEX IF NOT EXISTS chunk_terms ON mg_rag.chunks USING gin(document);
