import pytest
from run import Document, Question, aggregate, corpus, grade


def source(key: str, body: str) -> Document:
    return Document(id=key, title="example", text=body)


def test_datasets_use_the_same_corpus_and_disjoint_questions() -> None:
    docs, gold = corpus()
    alternate, stress = corpus(True)
    assert docs == alternate
    assert len(gold) == 25 and len(stress) == 10
    assert not {q.question for q in gold}.intersection(q.question for q in stress)


def test_grading_counts_missing_answers_and_truncates_at_five() -> None:
    q = Question(question="which?", relevant=["A", "B"], support=["evidence"])
    chunks = [source("x", "noise"), source("A", "evidence")]
    row = grade(q, chunks, "[A] evidence")
    assert row.recall_at_5 == row.reciprocal_rank == 0.5
    assert row.groundedness
    miss = grade(
        q, [source(str(i), "irrelevant") for i in range(5)] + chunks, "[A] evidence"
    )
    assert not miss.groundedness
    assert aggregate([row, miss])["mrr"] == 0.25


def test_extractive_citation_checks_detect_a_forged_quote_or_wrong_source() -> None:
    q = Question(question="which?", relevant=["A"], support=["fact"])
    docs = [source("A", "fact"), source("B", "distractor")]
    modified = grade(q, docs, "[A] fact invented")
    assert modified.citation_accuracy and not modified.quote_integrity
    assert not modified.groundedness
    wrong = grade(q, docs, "[B] distractor")
    assert wrong.quote_integrity and not wrong.citation_accuracy
    assert not wrong.groundedness
    assert not grade(q, docs, "fact").groundedness
    with pytest.raises(ValueError, match="duplicate"):
        grade(q, docs + docs, "[A] fact")
