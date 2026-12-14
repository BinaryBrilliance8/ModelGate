"""Live RAG checks against a disposable internal endpoint."""

import argparse
import os
from typing import Literal

import httpx
from pydantic import BaseModel, Field


class Hit(BaseModel):
    id: str
    text: str
    chunk: int = Field(ge=0)


class Results(BaseModel):
    results: list[Hit]


class Batch(BaseModel):
    documents: int
    chunks: int


def verify(client: httpx.Client) -> None:
    def headers(tenant: str) -> dict[str, str]:
        return {
            "Authorization": "Bearer " + os.environ["INTERNAL_TOKEN"],
            "X-Tenant-Id": tenant,
        }

    def write(tenant: str, collection: str, body: str) -> Batch:
        r = client.post(
            "/ingest",
            headers=headers(tenant),
            json={
                "collection_id": collection,
                "documents": [{"id": "shared", "title": "Shared", "text": body}],
            },
        )
        r.raise_for_status()
        return Batch.model_validate_json(r.content)

    def read(
        tenant: str, collection: str, mode: Literal["hybrid", "vector"]
    ) -> list[Hit]:
        r = client.post(
            "/retrieve",
            headers=headers(tenant),
            json={"collection_id": collection, "query": "marker", "k": 5, "mode": mode},
        )
        r.raise_for_status()
        return Results.model_validate_json(r.content).results

    client.get("/healthz").raise_for_status()
    denied = client.post(
        "/retrieve",
        headers={"X-Tenant-Id": "proof-a"},
        json={"collection_id": "isolation", "query": "marker"},
    )
    if denied.status_code != 401:
        raise RuntimeError("internal auth failed")
    if write("proof-a", "isolation", "marker " * 300).chunks < 2:
        raise RuntimeError("long input did not split")
    write("proof-b", "isolation", "other tenant")
    write("proof-a", "isolation-alt", "other collection")
    write("proof-a", "isolation", "replacement")
    for mode in ("vector", "hybrid"):
        for tenant, collection, text in (
            ("proof-a", "isolation", "replacement"),
            ("proof-b", "isolation", "other tenant"),
            ("proof-a", "isolation-alt", "other collection"),
        ):
            hits = read(tenant, collection, mode)
            if hits != [Hit(id="shared", text=text, chunk=0)]:
                raise RuntimeError("stale chunk or tenant boundary violated")
        if read("proof-c", "isolation", mode):
            raise RuntimeError("unexpected cross-tenant result")
    print(
        "RAG auth, chunk replacement, tenant and collection isolation passed in both modes."
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--url", default="http://127.0.0.1:8000")
    with httpx.Client(
        base_url=cli.parse_args().url, timeout=15, trust_env=False
    ) as client:
        verify(client)
