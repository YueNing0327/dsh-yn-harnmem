"""Hybrid search over file_store using 7:3 z-score fusion of vector + keyword results."""

import asyncio
import datetime
import os
from typing import Final

from ._ranking import HYBRID_CANDIDATES, demote_daily_index_hits, fuse_search_candidates
from ._section_budget import BUDGET, assemble_search_context, count_tokens
from ._source_format import ALL_RETURNED_MESSAGE, NO_RESULTS_MESSAGE, render_chunk_entries
from ._tool_context import _ToolContextMixin
from ..base_step import BaseStep
from ..file_io import extract_daily_date
from ...core.registry import R
from ...schema import FileChunk
from ...utils.documents.link_expansion import expand_links
from ...utils.files.paths import canonical_index_path

_DEFAULT_LIMIT_ENV: Final = "REME_SEARCH_LIMIT"
_DEFAULT_LIMIT: Final = 5


def _default_limit() -> int:
    value = os.getenv(_DEFAULT_LIMIT_ENV)
    if value is None:
        return _DEFAULT_LIMIT
    try:
        return int(value)
    except ValueError:
        return _DEFAULT_LIMIT


def _filter_values(value: object) -> set:
    """Normalize a scalar or collection-valued search filter."""
    if isinstance(value, (list, tuple, set, frozenset)):
        return set(value)
    return {value}


@R.register("search_step")
class SearchStep(_ToolContextMixin, BaseStep):
    """Hybrid search: run vector + keyword in parallel, fuse via z-score, filter, truncate."""

    SEARCH_SEEN_KEY: Final[str] = "search_seen_chunk_ids"

    def __init__(
        self,
        *args,
        seen_ttl_hours: float = 24,
        **kwargs,
    ):
        super().__init__(*args, **kwargs)
        self.seen_ttl_hours = seen_ttl_hours

    @staticmethod
    def _format_scores(scores: dict[str, float], hybrid: bool) -> str:
        """Format scores for the answer line: always show fused; show per-branch when hybrid."""
        parts = [f"score={scores.get('score', 0.0):.4f}"]
        if hybrid:
            for k in ("vector", "keyword"):
                v = scores.get(k)
                parts.append(f"{k}={v:.4f}" if v is not None else f"{k}=-")
        return " ".join(parts)

    @staticmethod
    def _now_ts() -> float:
        return datetime.datetime.now().timestamp()

    def _dedupe_tool_context(
        self,
        chunks: list[FileChunk],
        tool_context_id: str,
        limit: int,
    ) -> tuple[list[FileChunk], dict]:
        now = self.kwargs.get("clock", self._now_ts)()
        ttl = float(
            self.kwargs.get(
                "tool_context_chunk_ttl_seconds",
                float(self.seen_ttl_hours) * 60 * 60,
            ),
        )
        store = self._tool_context_store(tool_context_id)
        seen = store.get(self.SEARCH_SEEN_KEY, {})
        if not isinstance(seen, dict):
            seen = dict.fromkeys(seen, now)
        before_expire = len(seen)
        store[self.SEARCH_SEEN_KEY] = seen = {chunk_id: ts for chunk_id, ts in seen.items() if now - float(ts) < ttl}

        seen_before = len(seen)
        unvisited = [chunk for chunk in chunks if chunk.id not in seen]
        returned = unvisited[:limit]
        for chunk in returned:
            seen[chunk.id] = now

        return returned, {
            "tool_context_id": tool_context_id,
            "seen_before": seen_before,
            "skipped_seen": len(chunks) - len(unvisited),
            "seen_after": len(seen),
            "expired": before_expire - seen_before,
            "ttl_seconds": ttl,
        }

    async def _resolve_tag_filter(
        self,
        raw_tags: object,
        search_filter: dict,
    ) -> tuple[dict, dict | None, str | None]:
        """Merge tag-derived paths into the ordinary file-store filter."""
        if not raw_tags:
            return search_filter, None, None

        if not self.file_store.tag_index_enabled:
            self.logger.warning(
                f"[{self.name}] tags requested but tag_index_unavailable",
            )
            return (
                search_filter,
                {"requested": True, "applied": False, "reason": "tag_index_unavailable"},
                None,
            )
        tag_index = self.file_store.require_tag_index()
        if not tag_index.is_healthy:
            self.logger.warning(f"[{self.name}] tags requested but tag_index_unavailable")
            return (
                search_filter,
                {"requested": True, "applied": False, "reason": "tag_index_unavailable"},
                None,
            )

        normalized_tags = tag_index.normalize_query_tags(raw_tags)
        if not normalized_tags:
            return search_filter, None, "Error: tags contained no valid values"

        allowed_paths = set(await tag_index.paths_for_tags(normalized_tags, match_all=False))
        matched_path_count = len(allowed_paths)
        if not tag_index.is_healthy:
            self.logger.warning(
                f"[{self.name}] tag index became unhealthy during lookup",
            )
            return (
                search_filter,
                {"requested": True, "applied": False, "reason": "tag_index_unavailable"},
                None,
            )

        exact_paths = set()
        has_exact_path_filter = False
        for key in ("path", "paths"):
            if key in search_filter:
                has_exact_path_filter = True
                exact_paths.update(canonical_index_path(str(value)) for value in _filter_values(search_filter.pop(key)))
        if has_exact_path_filter:
            allowed_paths.intersection_update(exact_paths)
        search_filter["paths"] = sorted(allowed_paths)
        metadata = {
            "requested": True,
            "applied": True,
            "tags": normalized_tags,
            "matched_paths": matched_path_count,
        }
        return search_filter, metadata, None

    def _apply_runtime_scope(self, search_filter):
        """Restrict a task's search before ranking, independently of the public workspace API."""
        scope = self.context.get("_search_scope")
        if scope is None:
            return None
        from ...utils.files.workspace_files import WorkspaceFiles

        if scope not in {"digest", "personal", "procedure", "wiki"}:
            raise ValueError("Invalid injected memory search scope")
        files = WorkspaceFiles(self.workspace_path)
        root = files.path(self.config_value("digest_dir"))
        if scope != "digest":
            root = files.checked(root / scope)
        for key in ("path_prefix", "path_prefixes", "prefix", "prefixes"):
            search_filter.pop(key, None)
        search_filter["path_prefix"] = root.relative_to(files.workspace).as_posix().rstrip("/") + "/"
        return search_filter["path_prefix"]

    async def execute(self):
        assert self.context is not None
        self.context.response.metadata.pop("empty_result", None)
        self.context.response.metadata.pop("assembly", None)
        raw_query = self.context.get("query")
        query: str = "" if raw_query is None else str(raw_query).strip()
        limit: int = int(self.context.get("limit") or _default_limit())
        min_score: float = float(self.context.get("min_score") or 0.0)
        expand_links_enabled = self.context.get("expand_links")
        if not isinstance(expand_links_enabled, bool):
            expand_links_enabled = bool(self.kwargs.get("expand_links", True))
        max_links_per_direction: int = int(self.kwargs.get("max_links_per_direction", 10))
        tool_context_id: str = (self.context.get("tool_context_id", "") or "").strip()
        max_search_calls = self.context.get("max_search_calls")
        strict_date_filter: bool = bool(
            self.context.get("strict_date_filter") or self.kwargs.get("strict_date_filter", False),
        )

        if not query:
            self.context.response.success = False
            self.context.response.answer = "Error: query cannot be empty"
            self._assert_answer_budget()
            return self.context.response
        assert limit > 0, f"limit must be positive, got {limit}"

        if max_search_calls is not None:
            if not tool_context_id or self.app_context is None:
                raise ValueError("max_search_calls requires an application and tool_context_id")
            maximum = int(max_search_calls)
            if maximum < 1:
                raise ValueError("max_search_calls must be positive")
            budgets = self.app_context.metadata.setdefault("__search_call_budgets", {})
            budget = budgets.setdefault(tool_context_id, {"count": 0, "lock": asyncio.Lock()})
            async with budget["lock"]:
                if budget["count"] >= maximum:
                    self.logger.warning(
                        f"[{self.name}] search budget exhausted context={tool_context_id} limit={maximum}",
                    )
                    self.context.response.success = False
                    self.context.response.answer = f"Error: search call limit of {maximum} reached"
                    self._assert_answer_budget()
                    return self.context.response
                budget["count"] += 1
                self.logger.info(
                    f"[{self.name}] search budget context={tool_context_id} " f"call={budget['count']}/{maximum}",
                )

        candidates = HYBRID_CANDIDATES
        search_filter: dict = dict(self.context.get("search_filter", {}) or {})
        raw_tags = self.context.get("tags", []) or []

        # Promote top-level date parameters into search_filter for file_store.
        for date_key in ("start_date", "end_date"):
            value = self.context.get(date_key)
            if value and date_key not in search_filter:
                search_filter[date_key] = value

        # Validate and normalize date filters before they reach file_store.
        # _matches_search_filter does lexicographic string comparison against
        # path_date (always a canonical YYYY-MM-DD), so raw caller values like
        # "2026-2-28" or "abc" would produce silently wrong results.
        for date_key in ("start_date", "end_date"):
            raw = search_filter.get(date_key)
            if raw is None:
                continue
            normalized = extract_daily_date(raw)
            if normalized is None:
                # Fallback: accept non-zero-padded dates like "2024-1-5".
                try:
                    normalized = (
                        datetime.datetime.strptime(
                            str(raw).strip(),
                            "%Y-%m-%d",
                        )
                        .date()
                        .isoformat()
                    )
                except ValueError:
                    self.logger.warning(
                        f"Ignoring invalid {date_key}={raw!r}; " f"expected a valid YYYY-MM-DD date.",
                    )
                    del search_filter[date_key]
                    continue
            search_filter[date_key] = normalized

        if strict_date_filter:
            search_filter["strict_date_filter"] = True

        search_filter, tag_filter_metadata, tag_error = await self._resolve_tag_filter(raw_tags, search_filter)
        if tag_error is not None:
            self.context.response.success = False
            self.context.response.answer = tag_error
            if tag_filter_metadata is not None:
                self.context.response.metadata["tag_filter"] = tag_filter_metadata
            self._assert_answer_budget()
            return self.context.response

        scope_prefix = self._apply_runtime_scope(search_filter)

        if os.getenv("REME_TWINWAKE") == "1":
            from ...twinwake.search import run_search

            response = await run_search(self, query, search_filter, limit, min_score, tool_context_id)
            if response is not None:
                if tag_filter_metadata is not None:
                    response.metadata["tag_filter"] = tag_filter_metadata
                self._assert_answer_budget()
                return response

        vector_results, keyword_results = await asyncio.gather(
            self.file_store.vector_search(query, candidates, search_filter),
            self.file_store.keyword_search(query, candidates, search_filter),
        )

        self.logger.info(
            f"[{self.name}] query={query!r} candidates={candidates} "
            f"vector_hits={len(vector_results)} keyword_hits={len(keyword_results)}",
        )

        hybrid = bool(vector_results) and bool(keyword_results)
        fused = await fuse_search_candidates(self.file_store, query, vector_results, keyword_results)

        if min_score > 0.0:
            fused = [c for c in fused if c.score >= min_score]

        # A derived day index is link rows only: keep its score, rank it below notes.
        fused = demote_daily_index_hits(fused, str(self.config_value("daily_dir") or "daily"))

        pre_dedup_count = len(fused)
        dedup: dict | None = None
        if tool_context_id:
            fused, dedup = self._dedupe_tool_context(fused, tool_context_id, limit)
        else:
            fused = fused[:limit]

        async def load_links(paths):
            return await expand_links(self.file_store, paths, max_links_per_direction, path_prefix=scope_prefix)

        entries = render_chunk_entries(
            fused,
            self.config_value("session_dir"),
            score_fn=lambda chunk: self._format_scores(chunk.scores, hybrid),
        )
        link_expansion: dict[str, dict] = {}
        if fused:
            assembly = await assemble_search_context(
                self.file_store, fused, zip(fused, entries), search_filter, query,
                load_links=load_links if expand_links_enabled else None,
            )
            self.context.response.answer = assembly.body
            link_expansion = assembly.link_expansion
            self.context.response.metadata["assembly"] = {
                "tokens": assembly.tokens, "sections": assembly.sections,
            }
        else:
            message = ALL_RETURNED_MESSAGE if pre_dedup_count else NO_RESULTS_MESSAGE
            self.context.response.answer = ""
            self.context.response.metadata["empty_result"] = {
                "reason": "all_returned" if pre_dedup_count else "no_results", "message": message,
            }
            self.context.response.metadata["assembly"] = {"tokens": 0, "sections": []}
        self.logger.info(f"[{self.name}] assembly={self.context.response.metadata['assembly']}")
        self.context.response.metadata["results"] = [
            c.model_dump(exclude_none=True, exclude={"embedding"}) for c in fused
        ]
        self.context.response.metadata["link_expansion"] = link_expansion
        self.context.response.metadata["counts"] = {
            "vector": len(vector_results),
            "keyword": len(keyword_results),
            "returned": len(fused),
            "hybrid": hybrid,
        }
        if tag_filter_metadata is not None:
            self.context.response.metadata["tag_filter"] = tag_filter_metadata
        if dedup is not None:
            self.context.response.metadata["dedup"] = dedup
        self._assert_answer_budget()
        return self.context.response

    def _assert_answer_budget(self):
        # Keep the hard bound even when Python runs with assertions optimized out.
        if count_tokens(self.context.response.answer) > BUDGET:
            raise AssertionError("Search answer exceeds the 4,500-token budget")
