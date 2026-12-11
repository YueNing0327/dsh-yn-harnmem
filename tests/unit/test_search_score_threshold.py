"""Search thresholds operate on fused z-scores or native single-branch scores."""

import asyncio
from unittest.mock import AsyncMock, Mock

import pytest

from reme.components.file_store import BaseFileStore
from reme.core.context import RuntimeContext
from reme.schema import FileChunk
from reme.steps.index import SearchStep


@pytest.mark.parametrize(
    "mode,weight,min_score,expected_ids,expected_score",
    [
        ("hybrid_singleton", 0.7, 0.05, [], None),
        ("hybrid_singleton", 0.2, 0.05, [], None),
        ("hybrid_pair", 0.7, 1.0, ["match"], 1.0),
        ("hybrid_pair", 0.7, 0.01, ["match"], 1.0),
        ("hybrid_singleton", 0.7, 0, ["match"], 0.0),
        ("vector", 0.7, 0.05, ["match"], 0.9),
        ("keyword", 0.7, 1, ["match"], 8.0),
        ("vector", 1, 0.05, ["match"], 0.9),
        ("keyword", 0, 1, ["match"], 8.0),
        ("empty", 0.7, 0.05, [], None),
    ],
)
def test_search_score_threshold(mode, weight, min_score, expected_ids, expected_score):
    """Filter by the active score scale, including hits equal to a positive threshold."""
    vector = FileChunk(
        id="match",
        path="daily/match.md",
        text="matching memory",
        start_line=1,
        end_line=1,
        scores={"vector": 0.9, "score": 0.9},
    )
    keyword = vector.model_copy(update={"scores": {"keyword": 8.0, "score": 8.0}})
    if mode == "hybrid_pair":
        # Across two fully scored IDs, the high and low scores standardize to +1 and -1 in both branches.
        other = vector.model_copy(
            update={"id": "other", "path": "daily/other.md", "scores": {"vector": 0.1, "score": 0.1}},
        )
        other_keyword = other.model_copy(update={"scores": {"keyword": 4.0, "score": 4.0}})
        vector_hits, keyword_hits = [vector, other], [keyword, other_keyword]
    else:
        vector_hits = [vector] if mode in {"hybrid_singleton", "vector"} else []
        keyword_hits = [keyword] if mode in {"hybrid_singleton", "keyword"} else []
    store = Mock(spec=BaseFileStore)
    store.vector_search = AsyncMock(return_value=vector_hits)
    store.keyword_search = AsyncMock(return_value=keyword_hits)
    step = SearchStep(file_store=store, vector_weight=weight, expand_links=False)
    step.logger = Mock()

    response = asyncio.run(step(RuntimeContext(query="memory", min_score=min_score)))

    assert response.success
    assert [result["id"] for result in response.metadata["results"]] == expected_ids
    assert step.logger.warning.call_count == 0
    if expected_score is None:
        assert response.metadata["empty_result"]["reason"] == "no_results"
        assert response.answer == ""
        assert response.metadata["assembly"] == {"tokens": 0, "sections": []}
    else:
        assert response.metadata["results"][0]["scores"]["score"] == expected_score
