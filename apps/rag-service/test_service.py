import math
from collections.abc import Callable

import pytest
from fastapi import HTTPException
from features import chunks, embedding, lexical
from pydantic import ValidationError
from service import Document, Ingest, Query, authorize, rows


def test_overlap_preserves_boundary_and_does_not_repeat_a_tail() -> None:
    assert chunks("1 2 3 4 5 6", 4, 2) == ["1 2 3 4", "3 4 5 6"]
    assert chunks("one") == ["one"]
    assert chunks("  ") == []
    with pytest.raises(ValueError, match="overlap"):
        chunks("a", 2, 2)


def test_ingest_preparation_scopes_ids_and_bounds_pathological_text() -> None:
    doc = Document(id="doc", title="readme", text="x" * 16000)
    parts = rows(Ingest(collection_id="help", documents=[doc]), "viewer")
    assert len(parts) == 2 and all(len(row[5]) <= 16_000 for row in parts)
    assert all(row[:3] == ("viewer", "help", "doc") for row in parts)
    with pytest.raises(ValidationError):
        Ingest(collection_id="help", documents=[doc, doc])


@pytest.mark.parametrize(
    "bad",
    [
        lambda: Query(k=5, collection_id="!", query="bad"),
        lambda: Query(k=5, collection_id="ok", query="null\x00bytes"),
        lambda: Query(k=5, collection_id="ok", query="  "),
        lambda: Query(collection_id="ok", query="ab", k=0),
        lambda: Query.model_validate(
            {"collection_id": "help", "query": "ok", "tenant": "forged"}
        ),
    ],
)
def test_query_validation(bad: Callable[[], object]) -> None:
    with pytest.raises(ValidationError):
        bad()


def test_authorization_rejects_blank_or_invalid_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("INTERNAL_TOKEN", "test-secret-for-local-check")
    authorize("Bearer test-secret-for-local-check")
    for value in ("", "Bearer other", "not a credential"):
        with pytest.raises(HTTPException) as info:
            authorize(value)
        assert info.value.status_code == 401


def test_embeddings_are_unit_length_and_distinguish_negation_and_numbers() -> None:
    a = embedding("How do I restart the service?")
    assert len(a) == 768 and math.isclose(sum(x * x for x in a), 1.0)
    assert a == embedding("Reboot service please")
    assert a != embedding("Do not restart service")
    assert embedding("set ttl 10") != embedding("set ttl 20")
    assert lexical("a database -'x': ttl?") == "database OR x OR ttl"
