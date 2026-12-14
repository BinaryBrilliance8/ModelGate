"""Internal tenant-scoped search and CPU embeddings."""

from __future__ import annotations

import asyncio
import hmac
import json
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

import psycopg
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import FileResponse
from features import chunks, embedding, lexical
from psycopg import sql
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

ROOT = Path(__file__).resolve().parent
SCHEMA = sql.SQL((ROOT / "schema.sql").read_text())
SEARCH = sql.SQL((ROOT / "search.sql").read_text())
Identifier = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_:-]{1,80}$")]
Content = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=16000, pattern=r"^[^\x00]+$"
    ),
]


class Input(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class Document(Input):
    id: Identifier
    title: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, min_length=1, max_length=160, pattern=r"^[^\x00]+$"
        ),
    ]
    text: Content


class Ingest(Input):
    collection_id: Identifier
    documents: list[Document] = Field(min_length=1, max_length=128)

    @model_validator(mode="after")
    def bounded(self) -> Ingest:
        if len({d.id for d in self.documents}) != len(self.documents):
            raise ValueError("duplicate document IDs")
        if sum(len(d.text) for d in self.documents) > 200_000:
            raise ValueError("split the ingestion batch")
        return self


class Query(Input):
    collection_id: Identifier
    query: Content
    mode: Literal["vector", "hybrid"] = "hybrid"
    k: int = Field(5, ge=1, le=10)


class Embed(Input):
    text: Content


class Result(Input):
    id: str
    title: str
    text: str
    score: float
    chunk: int


def authorize(authorization: Annotated[str, Header()] = "") -> None:
    expected = "Bearer " + os.environ["INTERNAL_TOKEN"]
    if not hmac.compare_digest(authorization.encode(), expected.encode()):
        raise HTTPException(401, "unauthorized")


Tenant = Annotated[
    str, Header(alias="X-Tenant-Id", pattern=r"^[A-Za-z0-9_.:-]{1,128}$")
]


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    if len(os.environ.get("INTERNAL_TOKEN", "")) < 16:
        raise RuntimeError("INTERNAL_TOKEN must be at least 16 characters")
    async with AsyncConnectionPool(
        os.environ["DATABASE_URL"],
        min_size=1,
        max_size=6,
        kwargs={"prepare_threshold": None, "connect_timeout": 5},
        timeout=5,
        open=False,
    ) as pool:
        async with pool.connection() as db:
            await db.execute("SELECT pg_advisory_xact_lock(672066418)")
            await db.execute(SCHEMA)
        app.state.pool = pool
        yield


app = FastAPI(lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None)


def pool() -> AsyncConnectionPool[psycopg.AsyncConnection[tuple[object, ...]]]:
    return app.state.pool  # type: ignore[no-any-return]


@app.get("/healthz")
async def health() -> dict[str, bool]:
    async with pool().connection() as db:
        await db.execute("SELECT features FROM mg_rag.chunks LIMIT 0")
    return {"ok": True}


@app.post("/embed", dependencies=[Depends(authorize)])
async def embed(req: Embed, x_tenant: Tenant) -> dict[str, list[float]]:
    return {"embedding": await asyncio.to_thread(embedding, req.text)}


def encoded(v: str) -> str:
    return json.dumps(embedding(v), separators=(",", ":"))


def rows(req: Ingest, tenant: str) -> list[tuple[str, str, str, int, str, str, str]]:
    return [
        (
            tenant,
            req.collection_id,
            d.id,
            i,
            d.title,
            part,
            encoded(d.title + " " + part),
        )
        for d in req.documents
        for i, part in enumerate(chunks(d.text))
    ]


@app.post("/ingest", dependencies=[Depends(authorize)])
async def ingest(req: Ingest, x_tenant: Tenant) -> dict[str, int]:
    prepared = await asyncio.to_thread(rows, req, x_tenant)
    async with pool().connection() as db:
        # A collection lock serializes replacement, including the empty-row case.
        await db.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s,0))",
            (f"{x_tenant}/{req.collection_id}",),
        )
        await db.execute(
            """DELETE FROM mg_rag.chunks
            WHERE tenant_id=%s AND collection_id=%s AND source_id=ANY(%s::text[])""",
            (x_tenant, req.collection_id, [doc.id for doc in req.documents]),
        )
        async with db.cursor() as cursor:
            await cursor.executemany(
                """INSERT INTO mg_rag.chunks
                (tenant_id,collection_id,source_id,part,title,body,features)
                VALUES (%s,%s,%s,%s,%s,%s,%s::vector)""",
                prepared,
            )
    return {"documents": len(req.documents), "chunks": len(prepared)}


@app.post("/retrieve", dependencies=[Depends(authorize)])
async def retrieve(req: Query, x_tenant: Tenant) -> dict[str, list[Result]]:
    params = {
        "tenant": x_tenant,
        "collection": req.collection_id,
        "embedding": await asyncio.to_thread(encoded, req.query),
        "terms": lexical(req.query),
        "hybrid": req.mode == "hybrid",
        "k": req.k,
    }
    async with pool().connection() as db, db.cursor(row_factory=dict_row) as cursor:
        await cursor.execute(SEARCH, params)
        matches = await cursor.fetchall()
    return {"results": [Result.model_validate(item) for item in matches]}


@app.get("/eval/latest", dependencies=[Depends(authorize)])
async def latest() -> FileResponse:
    # Only the eval runner may write the shared directory.
    path = Path(os.getenv("REPORT_DIR", "/reports")) / "scorecard.json"
    if not path.is_file():
        raise HTTPException(404, "no evaluation published")
    return FileResponse(
        path, media_type="application/json", headers={"Cache-Control": "no-store"}
    )
