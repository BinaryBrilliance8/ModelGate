"""Portable signed feature hashing. Does not require hosted model calls."""

import hashlib
import itertools
import math
import re
import unicodedata
from collections import Counter

DIM = 768
STOP = frozenset(
    [
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "can",
        "could",
        "did",
        "do",
        "does",
        "for",
        "from",
        "give",
        "how",
        "i",
        "in",
        "is",
        "it",
        "me",
        "of",
        "on",
        "please",
        "should",
        "tell",
        "that",
        "the",
        "their",
        "this",
        "to",
        "using",
        "was",
        "what",
        "when",
        "where",
        "which",
        "who",
        "why",
        "will",
        "with",
        "would",
        "you",
        "your",
        "explain",
        "describe",
        "define",
        "definition",
        "about",
    ]
)

# Small, domain-general vocabulary. Keep numbers and negations in the vector.
GROUPS = (
    "restart reboot restartable restarting",
    "summarize summarize summarise summary recap",
    "slow delay delays latency lag",
    "quick fast speed accelerate",
    "durable persistent persist persistence durability",
    "database db databases",
    "cache caching cached caches",
    "evict eviction evictions",
    "retry retries retrying",
    "authenticate authentication login",
    "failure failures fail failed fails",
    "connection connections connected",
    "worker workers",
    "duplicate duplicates duplication repeated",
    "encrypt encrypted encryption",
    "retrieve retrieval retrieving fetch",
    "cost price pricing",
    "timeout timeouts deadline deadlines",
    "limit limits limiting throttle throttling",
    "transaction transactions transactional",
    "safe safely safety",
    "rotate rotation rotating",
    "queue queues queueing",
    "search searching lookup",
    "choose select picking",
    "difference compare comparison versus vs",
    "benefits advantages",
    "recovery recover recovering",
    "scaling scale scaled",
    "protect protection prevent prevents",
)
CANON = {word: group.split()[0] for group in GROUPS for word in group.split()}
TOKEN = re.compile(r"[^\W_]+", re.UNICODE)


def words(text: str) -> list[str]:
    return TOKEN.findall(unicodedata.normalize("NFKC", text).casefold())


def embedding(text: str) -> list[float]:
    """L2-normalized signed unigram and bigram projection with sublinear TF."""
    raw = words(text)
    terms = [CANON.get(t, t) for t in raw if t not in STOP] or raw or [text]
    counts = Counter(terms)
    pair_counts = Counter(" ".join(pair) for pair in itertools.pairwise(terms))
    vec = [0.0] * DIM
    for features, weight in ((counts, 1.0), (pair_counts, 0.33)):
        for term, n in features.items():
            digest = hashlib.blake2b(
                term.encode(), digest_size=8, person=b"modelgate-v1"
            ).digest()
            i = int.from_bytes(digest[:4], "big") % DIM
            vec[i] += (1 if digest[4] & 1 else -1) * weight * (1 + math.log(n))
    norm = math.sqrt(sum(v * v for v in vec))
    if not norm:
        # Total cancellation of signed hash collisions on a very short prompt.
        vec[0] = norm = 1.0
    return [v / norm for v in vec]


def chunks(text: str, width: int = 96, overlap: int = 20) -> list[str]:
    """Bound even a pathological single word before making overlapping windows."""
    if not 0 <= overlap < width:
        raise ValueError("invalid overlap")
    tokens = re.findall(r"\S{1,128}", text)
    out = []
    for offset in range(0, len(tokens), width - overlap):
        out.append(" ".join(tokens[offset : offset + width]))
        if offset + width >= len(tokens):
            break
    return out


def lexical(text: str) -> str:
    unique = dict.fromkeys(w for w in words(text) if w not in STOP and len(w) <= 64)
    return " OR ".join(list(unique)[:64])
