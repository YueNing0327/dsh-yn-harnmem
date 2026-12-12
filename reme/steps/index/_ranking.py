"""Ranking parameters shared by index search steps."""

import re
from math import isfinite, sqrt
from statistics import mean
from typing import Final

from ...schema import FileChunk

RRF_K: Final = 60
_MAX_CANDIDATES: Final = 200
HYBRID_CANDIDATES: Final = 30
_VECTOR_WEIGHT: Final = 0.7
_KEYWORD_WEIGHT: Final = 0.3


def candidate_count(limit: int, multiplier: float) -> int:
    """Bound the number of candidates fetched before filtering and ranking."""
    return min(_MAX_CANDIDATES, max(1, int(limit * multiplier)))


def _z_scores(ids: dict[str, FileChunk], observed: dict[str, float]) -> dict[str, float]:
    """Fill missing scores with the observed mean, then use union population variance."""
    if len(observed) < 2:
        return {}
    center = mean(observed.values())
    deviation = sqrt(sum((value - center) ** 2 for value in observed.values()) / len(ids))
    if not deviation:
        return {}
    return {key: (value - center) / deviation for key, value in observed.items()}


async def fuse_search_candidates(
    file_store,
    query: str,
    vector: list[FileChunk],
    keyword: list[FileChunk],
) -> list[FileChunk]:
    """Rank the top-k union by weighted z-score, keeping single-branch native scores."""
    if not vector or not keyword:
        return vector or keyword

    candidates = {chunk.id: chunk for chunk in keyword}
    candidates.update((chunk.id, chunk) for chunk in vector)
    vector_scores = {chunk.id: chunk.scores.get("vector", chunk.score) for chunk in vector}
    keyword_scores = {chunk.id: chunk.scores.get("keyword", chunk.score) for chunk in keyword}
    score_candidates = getattr(file_store, "score_search_candidates", None)
    vector_missing = candidates.keys() - vector_scores.keys()
    keyword_missing = candidates.keys() - keyword_scores.keys()
    if score_candidates is not None and (vector_missing or keyword_missing):
        extra_vector, extra_keyword = await score_candidates(query, vector_missing, keyword_missing)
        vector_scores.update((key, extra_vector[key]) for key in vector_missing & extra_vector.keys())
        keyword_scores.update((key, extra_keyword[key]) for key in keyword_missing & extra_keyword.keys())

    vector_scores = {key: value for key, value in vector_scores.items() if isfinite(value)}
    keyword_scores = {key: value for key, value in keyword_scores.items() if isfinite(value)}
    vector_z = _z_scores(candidates, vector_scores)
    keyword_z = _z_scores(candidates, keyword_scores)
    # Missing native scores remain absent in the output. Their imputed z-score is zero.
    results = []
    for key, chunk in candidates.items():
        scores = {name: value for name, value in chunk.scores.items() if name not in {"vector", "keyword", "score"}}
        if key in vector_scores:
            scores["vector"] = vector_scores[key]
        if key in keyword_scores:
            scores["keyword"] = keyword_scores[key]
        scores["score"] = _VECTOR_WEIGHT * vector_z.get(key, 0.0) + _KEYWORD_WEIGHT * keyword_z.get(key, 0.0)
        results.append(chunk.model_copy(update={"scores": scores}))
    return sorted(results, key=lambda chunk: chunk.score, reverse=True)


_DAILY_INDEX_NAME = re.compile(r"\d{4}-\d{2}-\d{2}\.md")


def is_daily_index_path(path: str, daily_dir: str = "daily") -> bool:
    """True only for the derived ``<daily_dir>/YYYY-MM-DD.md`` day index page."""
    prefix = f"{str(daily_dir or 'daily').strip('/')}/"
    if not path.startswith(prefix):
        return False
    return bool(_DAILY_INDEX_NAME.fullmatch(path[len(prefix):]))


def demote_daily_index_hits(chunks: list[FileChunk], daily_dir: str = "daily") -> list[FileChunk]:
    """Keep fused scores but rank day-index link rows below real note chunks.

    The day index is a derived page whose body is one ``- [[path]] name: ...`` row
    per note. Those rows match almost any query, so the page outscores the note it
    points at. This is a stable rank demotion: scores are untouched.
    """
    return sorted(chunks, key=lambda chunk: is_daily_index_path(chunk.path, daily_dir))
