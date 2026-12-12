"""Regression tests for daily index rank demotion (non-TwinWake & TwinWake) and R1 cache invariants."""

import pytest

from reme.components.file_store import BaseFileStore
from reme.components.file_store.local_file_store import LocalFileStore
from reme.core.context import RuntimeContext
from reme.enumeration import LinkScopeEnum
from reme.schema import FileChunk, FileLink, FileNode
from reme.steps.index import SearchStep
from reme.steps.index._ranking import is_daily_index_path
from reme.twinwake import search as twinwake_search
from reme.twinwake import twinwake_core


class ListOnlyStore(BaseFileStore):
    """Keyword-only store: fusion keeps the given order so demotion is observable."""

    def __init__(self, chunks: list[FileChunk]):
        super().__init__(name="list_only_store")
        self.chunks = chunks
        self.calls: list[tuple[str, str, int, dict]] = []

    async def upsert(self, files: list[tuple[FileNode, list[FileChunk]]]) -> None:
        del files

    async def delete(self, path: str | list[str]) -> None:
        del path

    async def clear(self) -> None:
        self.chunks.clear()
        self.calls.clear()

    async def get_nodes(self, paths: list[str] | None = None) -> list[FileNode]:
        del paths
        return []

    async def get_outlinks(self, path: str, scope: LinkScopeEnum = LinkScopeEnum.REAL) -> list[FileLink]:
        del path, scope
        return []

    async def get_inlinks(self, path: str, scope: LinkScopeEnum = LinkScopeEnum.REAL) -> list[FileLink]:
        del path, scope
        return []

    async def vector_search(self, query: str, limit: int, search_filter: dict) -> list[FileChunk]:
        self.calls.append(("vector", query, limit, search_filter))
        return []

    async def keyword_search(self, query: str, limit: int, search_filter: dict) -> list[FileChunk]:
        self.calls.append(("keyword", query, limit, search_filter))
        return self.chunks[:limit]


class StubLocalFileStore(LocalFileStore):
    """In-memory LocalFileStore returning deterministic keyword rankings for TwinWake tests."""

    def __init__(self, chunks: list[FileChunk], *, ranked_ids: list[str] | None = None):
        super().__init__(embedding_store="", keyword_index="default", file_graph="default")
        self.file_chunks = {c.id: c for c in chunks}
        self._ranked_ids = list(ranked_ids) if ranked_ids is not None else [c.id for c in chunks]

    def _require_readable_index(self) -> None:
        pass

    async def vector_search(self, query: str, limit: int, search_filter: dict) -> list[FileChunk]:
        del query, limit, search_filter
        return []

    async def keyword_search(self, query: str, limit: int, search_filter: dict) -> list[FileChunk]:
        del query, search_filter
        return [self.file_chunks[cid] for cid in self._ranked_ids if cid in self.file_chunks][:limit]


def _chunk(chunk_id: str, path: str, text: str, score: float) -> FileChunk:
    return FileChunk(
        id=chunk_id,
        path=path,
        text=text,
        start_line=1,
        end_line=1,
        scores={"keyword": score, "score": score},
    )


def test_is_daily_index_path_only_matches_day_pages():
    """The helper targets <daily_dir>/YYYY-MM-DD.md and nothing else."""
    assert is_daily_index_path("daily/2026-12-10.md")
    assert is_daily_index_path("memory/daily/2026-12-10.md", "memory/daily")
    assert not is_daily_index_path("daily/2026-12-10/alpha-note.md")
    assert not is_daily_index_path("digest/2026-12-10.md")
    assert not is_daily_index_path("daily/2026-12-10.md.bak")
    assert not is_daily_index_path("daily/proactive.md")


@pytest.mark.asyncio
async def test_day_index_link_rows_rank_below_the_note_they_point_at(monkeypatch):
    """Rank-only demotion: the index keeps its fused score but loses top-1."""
    monkeypatch.delenv("REME_TWINWAKE", raising=False)
    index = _chunk("index", "daily/2026-12-10.md", "- [[daily/2026-12-10/alpha-note.md]] name: alpha", 9.0)
    note = _chunk("note", "daily/2026-12-10/alpha-note.md", "alpha body", 4.0)
    step = SearchStep(file_store=ListOnlyStore([index, note]), expand_links=False)

    resp = await step(RuntimeContext(query="alpha", limit=2))

    assert resp.success is True
    assert [row["id"] for row in resp.metadata["results"]] == ["note", "index"]
    assert resp.metadata["results"][1]["scores"]["score"] == pytest.approx(9.0)
    assert resp.answer.index("daily/2026-12-10/alpha-note.md") < resp.answer.index("daily/2026-12-10.md:")


@pytest.mark.asyncio
async def test_twinwake_fallback_demotes_daily_index_at_limit_1_and_preserves_scores(monkeypatch):
    """Under REME_TWINWAKE=1 fallback path, daily index link rows rank below notes without score mutation."""
    monkeypatch.setenv("REME_TWINWAKE", "1")
    monkeypatch.setattr(twinwake_search, "build_selector", lambda *args, **kwargs: None)

    index = _chunk("index", "daily/2026-12-10.md", "- [[daily/2026-12-10/alpha-note.md]] name: alpha", 9.0)
    note = _chunk("note", "daily/2026-12-10/alpha-note.md", "alpha body content", 4.0)
    store = StubLocalFileStore([index, note], ranked_ids=["index", "note"])
    step = SearchStep(file_store=store, expand_links=False)

    resp1 = await step(RuntimeContext(query="alpha", limit=1))
    assert resp1.success is True
    assert resp1.metadata["twinwake"]["trace"]["selection_path"] == "fallback"
    assert [row["id"] for row in resp1.metadata["results"]] == ["note"]
    assert resp1.metadata["results"][0]["scores"]["score"] == pytest.approx(4.0)
    assert "daily/2026-12-10/alpha-note.md" in resp1.answer
    assert "daily/2026-12-10.md:" not in resp1.answer

    resp2 = await step(RuntimeContext(query="alpha", limit=2))
    assert resp2.success is True
    assert resp2.metadata["twinwake"]["trace"]["selection_path"] == "fallback"
    assert [row["id"] for row in resp2.metadata["results"]] == ["note", "index"]
    assert resp2.metadata["twinwake"]["selected_source_ids"] == ["note", "index"]
    assert resp2.metadata["results"][0]["scores"]["score"] == pytest.approx(4.0)
    assert resp2.metadata["results"][1]["scores"]["score"] == pytest.approx(9.0)


@pytest.mark.asyncio
async def test_twinwake_model_selection_demotes_daily_index_at_limit_1_and_preserves_scores(monkeypatch):
    """Under REME_TWINWAKE=1 model selection path, notes beat daily index link rows at limit=1 and limit=2."""
    monkeypatch.setenv("REME_TWINWAKE", "1")

    seen_calls: list[dict] = []

    def _make_selector(reverse_order: bool):
        async def _select(call: dict) -> dict:
            seen_calls.append(call)
            cand_ids = [c["id"] for c in call["candidates"]]
            if reverse_order:
                cand_ids = list(reversed(cand_ids))
            return {"ids": cand_ids, "due_ids": [], "link": "", "must": [], "avoid": ""}

        return _select

    index = _chunk("index", "daily/2026-12-10.md", "- [[daily/2026-12-10/alpha-note.md]] name: alpha", 9.0)
    note = _chunk("note", "daily/2026-12-10/alpha-note.md", "alpha body content", 4.0)
    store = StubLocalFileStore([index, note], ranked_ids=["index", "note"])
    step = SearchStep(file_store=store, expand_links=False)

    # limit=1: demotion runs before candidate/base truncation so note is the leading base candidate.
    monkeypatch.setattr(twinwake_search, "build_selector", lambda *args, **kwargs: _make_selector(False))
    resp1 = await step(RuntimeContext(query="alpha", limit=1))
    assert resp1.success is True
    assert resp1.metadata["twinwake"]["trace"]["selection_path"] == "model"
    assert [row["id"] for row in resp1.metadata["results"]] == ["note"]
    assert resp1.metadata["results"][0]["scores"]["score"] == pytest.approx(4.0)
    assert seen_calls[-1]["candidates"][0]["source_ids"] == ["note"]

    # limit=2: even if the model returns [index, note], stable demotion keeps note ahead and score unchanged.
    monkeypatch.setattr(twinwake_search, "build_selector", lambda *args, **kwargs: _make_selector(True))
    resp2 = await step(RuntimeContext(query="alpha", limit=2))
    assert resp2.success is True
    assert resp2.metadata["twinwake"]["trace"]["selection_path"] == "model"
    assert [row["id"] for row in resp2.metadata["results"]] == ["note", "index"]
    assert resp2.metadata["results"][0]["scores"]["score"] == pytest.approx(4.0)
    assert resp2.metadata["results"][1]["scores"]["score"] == pytest.approx(9.0)


@pytest.mark.asyncio
async def test_twinwake_large_store_snapshot_signature_invalidates_on_path_change(monkeypatch):
    """Astra #2: >256 chunks fast snapshot signature must invalidate when a chunk's path changes A -> B."""
    monkeypatch.setenv("REME_TWINWAKE", "1")
    monkeypatch.setattr(twinwake_search, "build_selector", lambda *args, **kwargs: None)

    chunks = [
        _chunk(f"pad-{i}", f"notes/pad-{i}.md", f"padding entry {i}", 1.0)
        for i in range(256)
    ]
    target = _chunk("target", "notes/path-a.md", "unique target payload", 8.0)
    chunks.append(target)
    assert len(chunks) == 257

    store = StubLocalFileStore(chunks, ranked_ids=["target"])
    step = SearchStep(file_store=store, expand_links=False)

    # 1) Warm cache on 257 chunks
    r1 = await step(RuntimeContext(query="unique target", limit=1))
    assert r1.success is True
    assert r1.metadata["twinwake"]["trace"]["timing"]["snapshot_cache_hit"] is False
    assert r1.metadata["results"][0]["path"] == "notes/path-a.md"

    # 2) Repeat query hits snapshot cache
    r2 = await step(RuntimeContext(query="unique target", limit=1))
    assert r2.success is True
    assert r2.metadata["twinwake"]["trace"]["timing"]["snapshot_cache_hit"] is True
    assert r2.metadata["results"][0]["path"] == "notes/path-a.md"

    # 3) Mutate only the path A -> B on the same chunk object; cache MUST invalidate
    target.path = "notes/path-b.md"
    r3 = await step(RuntimeContext(query="unique target", limit=1))
    assert r3.success is True
    assert r3.metadata["twinwake"]["trace"]["timing"]["snapshot_cache_hit"] is False
    assert r3.metadata["results"][0]["path"] == "notes/path-b.md"
    assert "notes/path-b.md" in r3.answer


@pytest.mark.asyncio
async def test_twinwake_core_resyncs_on_concurrent_source_id_hash_mismatch():
    """Astra #1: if Node's sourceStore was overwritten by a newer hash for the same source_id, retrieve resyncs."""
    v1 = {
        "source_id": "shared-src",
        "path": "notes/shared.md",
        "start_line": 1,
        "end_line": 1,
        "turn": None,
        "time": None,
        "utterances": [{"speaker": None, "text": "version one body"}],
    }
    v2 = {
        "source_id": "shared-src",
        "path": "notes/shared.md",
        "start_line": 1,
        "end_line": 1,
        "turn": None,
        "time": None,
        "utterances": [{"speaker": None, "text": "version two body"}],
    }
    req_v1 = {
        "schema_version": 1,
        "request_id": "req-v1",
        "question": "version one",
        "now": "2026-12-11T18:00:00+08:00",
        "cutoff_turn": None,
        "sources": [v1],
        "base_candidate_ids": ["shared-src"],
        "limits": {"max_append": 0, "max_candidates": 1, "max_selected": 1, "max_model_tokens": 250},
        "profile": "short",
    }
    req_v2 = {**req_v1, "request_id": "req-v2", "sources": [v2]}

    # Warm bridge with v1, then overwrite with v2, then retrieve v1 expecting hash-v1.
    res1 = await twinwake_core.retrieve(req_v1, source_hashes=["hash-v1"])
    assert res1["selected_sources"][0]["utterances"][0]["text"] == "version one body"

    res2 = await twinwake_core.retrieve(req_v2, source_hashes=["hash-v2"])
    assert res2["selected_sources"][0]["utterances"][0]["text"] == "version two body"

    res3 = await twinwake_core.retrieve(req_v1, source_hashes=["hash-v1"])
    assert res3["selected_sources"][0]["utterances"][0]["text"] == "version one body"
