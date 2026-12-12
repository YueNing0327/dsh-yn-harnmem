"""TwinWake in ReMe's ordinary hybrid search job."""

import asyncio
from collections import OrderedDict
from datetime import datetime, timezone
from hashlib import blake2b, sha256
import json
import os
from time import monotonic
from uuid import uuid4

from . import settings_for
from .l4_pack import (
    clear_card as _clear_card,
    pack_l4_context,
    render_card as _render_card,
    select_neighbors as _select_neighbors,
)
from .projection import (
    Evidence,
    _raw,
    _transcript,
    _utterance,
    _valid_path,
    chronological,
)
from .selector import SelectorCancelledError, SelectorTimeoutError, build_selector
from ..components.file_store.local_file_store import LocalFileStore
from ..components.keyword_index.bm25_index import BM25Index
from ..steps.index._ranking import (
    HYBRID_CANDIDATES,
    demote_daily_index_hits,
    fuse_search_candidates,
    is_daily_index_path,
)
from ..steps.index._section_budget import BUDGET, count_tokens
from ..steps.index._source_format import ALL_RETURNED_MESSAGE, NO_RESULTS_MESSAGE, is_session_path
from ..utils.files.paths import canonical_index_path

_MAX_BASE = 2 * HYBRID_CANDIDATES
_MAX_SELECTED = 12
_NEIGHBOR_SEEDS = 5
_MAX_APPEND = 12
_MODEL_TOKENS = 250
_SNAPSHOT_CACHE_LIMIT = 64
_SUPERSET_CACHE_LIMIT = 4
_CHUNK_PROJ_CACHE_LIMIT = 65536
_MAX_UTC = datetime(9999, 12, 31, 23, 59, 59, tzinfo=timezone.utc)
_UNHASHABLE = object()

# Process-wide LRU cache for per-chunk projection and content hashes.
_CHUNK_PROJ_CACHE: OrderedDict = OrderedDict()


def _text_digest(text: str) -> str:
    return blake2b(text.encode("utf-8", errors="replace"), digest_size=12).hexdigest()


def _source_content_hash(source: dict) -> str:
    h = blake2b(digest_size=12)
    h.update(str(source["source_id"]).encode("utf-8", errors="replace"))
    h.update(b"|")
    h.update(str(source.get("path", "")).encode("utf-8", errors="replace"))
    h.update(b"|")
    h.update(f"{source.get('start_line')}-{source.get('end_line')}|{source.get('turn')}|{source.get('time')}".encode("ascii"))
    for utt in source.get("utterances") or ():
        h.update(b"\x00")
        h.update(str(utt.get("speaker")).encode("ascii", errors="replace"))
        h.update(b":")
        h.update(str(utt.get("text", "")).encode("utf-8", errors="replace"))
    return h.hexdigest()


def _project_chunks_cached(chunks, *, session_dir, visibility, now):
    """Equivalent of projection.project() backed by a process-wide chunk LRU."""
    allowed = visibility.paths if visibility else None
    cutoff = visibility.cutoff_turn if visibility else None
    scoped = []
    for chunk in chunks:
        path = canonical_index_path(chunk.path)
        if (
            not _valid_path(path)
            or (allowed is not None and path not in allowed)
            or not 0 < chunk.start_line <= chunk.end_line
        ):
            continue
        trail = chunk.metadata.get("section_path")
        trail_key = tuple(trail) if isinstance(trail, (tuple, list)) and all(isinstance(p, str) for p in trail) else None
        text = chunk.text or ""
        if not text.strip():
            continue
        scoped.append((chunk, path, trail_key, text))

    evidence = {}
    source_hashes = {}
    for chunk, path, trail_key, text in scoped:
        t_dig = _text_digest(text)
        proj_key = (
            chunk.id,
            path,
            chunk.start_line,
            chunk.end_line,
            trail_key,
            t_dig,
            session_dir,
        )
        cached = _CHUNK_PROJ_CACHE.get(proj_key)
        if cached is not None:
            _CHUNK_PROJ_CACHE.move_to_end(proj_key)
        else:
            raw = _raw(chunk)
            if not raw.strip():
                cached = False
            else:
                start_time = end_time = None
                body = raw
                if is_session_path(path, session_dir):
                    utterances, body, start_time, end_time = _transcript(raw)
                else:
                    utterances = [_utterance(raw)]
                if not any(entry["text"].strip() for entry in utterances):
                    cached = False
                else:
                    source = dict(
                        source_id=chunk.id,
                        path=path,
                        start_line=chunk.start_line,
                        end_line=chunk.end_line,
                        turn=None,
                        time=start_time.isoformat() if start_time is not None and start_time == end_time else None,
                        utterances=utterances,
                    )
                    cached = (source, body, start_time, end_time, _source_content_hash(source))
            _CHUNK_PROJ_CACHE[proj_key] = cached
            if len(_CHUNK_PROJ_CACHE) > _CHUNK_PROJ_CACHE_LIMIT:
                _CHUNK_PROJ_CACHE.popitem(last=False)

        if not cached:
            continue
        source, body, start_time, end_time, src_hash = cached
        if end_time is not None and end_time > now:
            continue
        if visibility and allowed is None and (start_time is None or cutoff is not None):
            continue
        evidence[chunk.id] = Evidence(chunk, source, body, start_time, end_time)
        source_hashes[chunk.id] = src_hash
    return evidence, source_hashes


def _env_timeout(name: str, default: float) -> float:
    raw = os.getenv(name)
    if not raw:
        return default
    try:
        val = float(raw)
        return val if val > 0 else default
    except ValueError:
        return default


class _HistoricalPrefix:
    """Reuse native retrieval on the actual as-of chunk and posting snapshot."""

    vector_search = LocalFileStore.vector_search.__wrapped__
    keyword_search = LocalFileStore.keyword_search.__wrapped__
    score_search_candidates = LocalFileStore.score_search_candidates.__wrapped__

    def __init__(self, store, evidence):
        self.file_chunks = {key: entry.chunk for key, entry in evidence.items()}
        self._get_query_embedding = store._get_query_embedding
        self._embedding_dim_matches = store._embedding_dim_matches
        original = store.keyword_index
        self.keyword_index = None
        if original is not None:
            if not isinstance(original, BM25Index):
                raise ValueError("Historical TwinWake requires the native BM25 index")
            self.keyword_index = BM25Index(k1=original.k1, b=original.b)
            self.keyword_index.tokenizer = original.tokenizer
            rows = original.shard_rows(list(self.file_chunks))
            self.keyword_index.restore_shards(1 + max((row[0] for row in rows), default=-1), rows)

    @staticmethod
    def _require_readable_index():
        pass

    @staticmethod
    def _prepare_search_filter(_):
        return lambda chunk: True


def _filter_cache_key(search_filter):
    if not search_filter:
        return None
    try:
        return json.dumps(search_filter, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    except TypeError:
        return _UNHASHABLE


def _store_snapshot_signature(store):
    chunks = store.file_chunks
    h = sha256()
    h.update(f"{len(chunks)}:{id(store.keyword_index)}:".encode("ascii"))
    for key, chunk in chunks.items():
        h.update(str(key).encode("utf-8", errors="replace"))
        h.update(b":")
        h.update(str(getattr(chunk, "path", "")).encode("utf-8", errors="replace"))
        h.update(b":")
        h.update(f"{getattr(chunk, 'start_line', '')}-{getattr(chunk, 'end_line', '')}".encode("ascii"))
        h.update(b":")
        text = getattr(chunk, "text", "") or ""
        h.update(text.encode("utf-8", errors="replace"))
        meta = getattr(chunk, "metadata", None)
        if meta:
            meta_json = json.dumps(meta, sort_keys=True, ensure_ascii=False, default=str, separators=(",", ":"))
            h.update(b":")
            h.update(meta_json.encode("utf-8", errors="replace"))
        h.update(b"\n")
    return h.hexdigest()


def _sources_fingerprint(store_sig, ordered_sources):
    h = sha256()
    h.update(store_sig.encode("ascii"))
    h.update(f"|{len(ordered_sources)}|".encode("ascii"))
    for src in ordered_sources:
        h.update(str(src["source_id"]).encode("utf-8", errors="replace"))
        h.update(b":")
        h.update(str(src.get("turn")).encode("ascii"))
        h.update(b":")
        h.update(str(src.get("time")).encode("ascii"))
        for utt in src.get("utterances") or ():
            h.update(b"|")
            h.update(str(utt.get("speaker")).encode("ascii", errors="replace"))
            h.update(b":")
            h.update(str(utt.get("text", "")).encode("utf-8", errors="replace"))
        h.update(b"\n")
    return h.hexdigest()


def _meta_fingerprint_item(meta):
    if not meta:
        return None
    try:
        items = tuple((k, tuple(v) if isinstance(v, list) else v) for k, v in sorted(meta.items()))
        hash(items)
        return items
    except TypeError:
        return json.dumps(meta, sort_keys=True, ensure_ascii=False, default=str, separators=(",", ":"))


def _fast_store_snapshot_signature(store):
    chunks = store.file_chunks
    n = len(chunks)
    if n <= 256:
        return _store_snapshot_signature(store)
    # Large stores (e.g. M02 per-question physical slices): avoid hashing 9MB+ text
    # on every new store instance; identity tuple captures length, object refs,
    # path, text ref/len, line intervals, and filtering-relevant metadata values.
    return (
        n,
        id(store.keyword_index),
        tuple(
            (
                key,
                id(chunk),
                getattr(chunk, "path", ""),
                id(getattr(chunk, "text", None)),
                len(getattr(chunk, "text", "") or ""),
                getattr(chunk, "start_line", None),
                getattr(chunk, "end_line", None),
                _meta_fingerprint_item(getattr(chunk, "metadata", None)),
            )
            for key, chunk in chunks.items()
        ),
    )


def _superset_cache_for(store):
    cache = getattr(store, "__twinwake_superset_cache", None)
    if cache is None:
        cache = OrderedDict()
        setattr(store, "__twinwake_superset_cache", cache)
    return cache


def _filter_projected_evidence(all_evidence, *, visibility, now):
    """Exact in-memory equivalent of projection.project()'s visibility/now filter."""
    allowed = visibility.paths if visibility else None
    cutoff = visibility.cutoff_turn if visibility else None
    evidence = {}
    extra_filtered = False
    for cid, entry in all_evidence.items():
        if allowed is not None and entry.source["path"] not in allowed:
            extra_filtered = True
            continue
        turn = entry.source["turn"]
        start_time = entry.first_time
        end_time = entry.last_time
        if (end_time is not None and end_time > now) or (cutoff is not None and turn is not None and turn > cutoff):
            continue
        if visibility and allowed is None and (start_time is None or (cutoff is not None and turn is None)):
            extra_filtered = True
            continue
        evidence[cid] = entry
    return evidence, extra_filtered


def _snapshot_cache_for(store):
    cache = getattr(store, "__twinwake_snapshot_cache", None)
    if cache is None:
        cache = OrderedDict()
        setattr(store, "__twinwake_snapshot_cache", cache)
    return cache


async def _scoped_retrieval(step, query, search_filter, settings, now):
    store = step.file_store
    session_dir = step.config_value("session_dir")
    filter_key = _filter_cache_key(search_filter)
    vis = settings.visibility
    vis_key = (
        (vis.now.isoformat(), vis.cutoff_turn, vis.paths, vis.profile)
        if vis is not None
        else None
    )

    r1_opt = os.getenv("REME_TWINWAKE_R1_OPT", "1") != "0"

    # All bundled backends derive from LocalFileStore. Freeze membership, then
    # release the maintenance guard before invoking the selector.
    async with store._maintenance_guard():
        store._require_readable_index()
        store_sig = _fast_store_snapshot_signature(store)
        cache = _snapshot_cache_for(store)
        cache_key = (
            (store_sig, session_dir, filter_key, vis_key, r1_opt)
            if filter_key is not _UNHASHABLE
            else None
        )
        cached = cache.get(cache_key) if cache_key is not None else None
        # For live (visibility is None) queries, reuse cached snapshot ONLY if:
        # 1) no future-dated chunk was hidden when building the snapshot,
        # 2) now has not moved backwards before built_now, and
        # 3) no cached evidence entry has a timestamp after now.
        if cached is not None and vis is None:
            built_now = cached["built_now"]
            max_ev_time = cached["max_evidence_time"]
            if (
                cached["has_future_chunks"]
                or now < built_now
                or (max_ev_time is not None and max_ev_time > now)
            ):
                cached = None

        if cached is not None:
            cache.move_to_end(cache_key)
            evidence = cached["evidence"]
            search_store = cached["search_store"]
            native_filter = cached["native_filter"]
            ordered_sources = cached["ordered_sources"]
            ordered_hashes = cached["ordered_hashes"]
            snapshot_cache_hit = True
            bm25_rebuilt = False
        else:
            matches = store._prepare_search_filter(search_filter)
            matched_chunks = [chunk for chunk in store.file_chunks.values() if matches(chunk)]
            evidence, hash_by_id = _project_chunks_cached(
                matched_chunks,
                session_dir=session_dir,
                visibility=vis,
                now=now,
            )
            bm25_rebuilt = False
            if r1_opt:
                all_visible_unfiltered = (
                    len(evidence) == len(matched_chunks)
                    and len(matched_chunks) == len(store.file_chunks)
                )
                if all_visible_unfiltered or (vis is None and len(evidence) == len(matched_chunks)):
                    if (
                        vis is not None
                        and store.keyword_index is not None
                        and not isinstance(store.keyword_index, BM25Index)
                    ):
                        raise ValueError("Historical TwinWake requires the native BM25 index")
                    search_store, native_filter = store, search_filter
                else:
                    if len(evidence) > 512:
                        search_store = await asyncio.to_thread(_HistoricalPrefix, store, evidence)
                    else:
                        search_store = _HistoricalPrefix(store, evidence)
                    native_filter = {}
                    bm25_rebuilt = True
            else:
                if vis is None and len(evidence) == len(matched_chunks):
                    search_store, native_filter = store, search_filter
                else:
                    search_store, native_filter = _HistoricalPrefix(store, evidence), {}
                    bm25_rebuilt = True
            ordered_sources = chronological(evidence)
            ordered_hashes = [hash_by_id[src["source_id"]] for src in ordered_sources]
            snapshot_cache_hit = False
            max_ev_time = max(
                (entry.last_time for entry in evidence.values() if entry.last_time is not None),
                default=None,
            )
            if cache_key is not None:
                cache[cache_key] = {
                    "evidence": evidence,
                    "search_store": search_store,
                    "native_filter": native_filter,
                    "ordered_sources": ordered_sources,
                    "ordered_hashes": ordered_hashes,
                    "has_future_chunks": len(evidence) < len(matched_chunks),
                    "built_now": now,
                    "max_evidence_time": max_ev_time,
                }
                while len(cache) > _SNAPSHOT_CACHE_LIMIT:
                    cache.popitem(last=False)

        vector = await search_store.vector_search(query, HYBRID_CANDIDATES, native_filter)
        keyword = await search_store.keyword_search(query, HYBRID_CANDIDATES, native_filter)
        fused = await fuse_search_candidates(search_store, query, vector, keyword)

    snapshot_meta = {
        "store_sig": store_sig,
        "ordered_sources": ordered_sources,
        "ordered_hashes": ordered_hashes,
        "snapshot_cache_hit": snapshot_cache_hit,
        "bm25_rebuilt": bm25_rebuilt,
    }
    return evidence, vector, keyword, fused, snapshot_meta


def _neighbors(selected, evidence):
    return _select_neighbors(selected, evidence, count_tokens, neighbor_seeds=_NEIGHBOR_SEEDS)


def _pack(evidence, selected, card, scored, format_score, *, tz_offset_minutes=None):
    return pack_l4_context(
        evidence,
        selected,
        card,
        scored,
        format_score,
        count_tokens,
        budget=BUDGET,
        tz_offset_minutes=tz_offset_minutes,
    )


async def run_search(step, query, search_filter, limit, min_score, tool_context_id):
    """Return None for backends without the native scoped snapshot contract."""
    if not isinstance(step.file_store, LocalFileStore):
        if settings_for(step.app_context).visibility is not None:
            raise ValueError("Historical TwinWake requires a local file store")
        return None
    settings = settings_for(step.app_context)
    if tool_context_id and step.app_context is not None:
        # Serialize use of the existing seen set for overlapping same-context calls.
        locks = step.app_context.metadata.setdefault("__twinwake_context_locks", {})
        lock = locks.setdefault(tool_context_id, asyncio.Lock())
        async with lock:
            return await _run(step, query, search_filter, limit, min_score, tool_context_id, settings)
    return await _run(step, query, search_filter, limit, min_score, tool_context_id, settings)


async def _run(step, query, search_filter, limit, min_score, tool_context_id, settings):
    total_start = monotonic()
    now = settings.visibility.now if settings.visibility else datetime.now(timezone.utc)
    prepare_start = monotonic()
    evidence, vector, keyword, fused, snapshot_meta = await _scoped_retrieval(
        step, query, search_filter, settings, now
    )
    prepare_ms = round((monotonic() - prepare_start) * 1000.0, 2)

    hybrid = bool(vector and keyword)
    daily_dir = str(step.config_value("daily_dir") or "daily")
    # A derived day index is link rows only: keep its score, rank it below notes
    # before candidate truncation, limit slicing, and tool-context deduplication.
    fused = demote_daily_index_hits(fused, daily_dir)
    cap = min(len(dict.fromkeys(chunk.id for chunk in fused if chunk.id in evidence)), _MAX_BASE)
    scored = {c.id: c for c in fused if c.id in evidence and (min_score <= 0 or c.score >= min_score)}
    eligible = list(scored)
    ordered_sources = snapshot_meta["ordered_sources"]
    ordered_hashes = snapshot_meta["ordered_hashes"]
    if tool_context_id:
        _, details = step._dedupe_tool_context([], tool_context_id, 0)
        seen = step._tool_context_store(tool_context_id)[step.SEARCH_SEEN_KEY]
        if seen:
            eligible = [key for key in eligible if key not in seen]
            evidence = {key: entry for key, entry in evidence.items() if key not in seen}
            cap = min(cap, len(eligible))
            filtered_pairs = [
                (src, h)
                for src, h in zip(ordered_sources, ordered_hashes)
                if src["source_id"] not in seen
            ]
            ordered_sources = [p[0] for p in filtered_pairs]
            ordered_hashes = [p[1] for p in filtered_pairs]
    else:
        details = None
    max_selected = min(limit, _MAX_SELECTED, cap)
    selected = eligible[:max_selected]
    card = _clear_card()
    appended = []
    candidate_ids = eligible[:cap]
    request_id = uuid4().hex
    trace = {
        "selection_path": "fallback",
        "fallback_reason": "empty_candidates",
        "model_called": False,
        "timing": {
            "prepare_ms": prepare_ms,
            "bridge_ms": 0.0,
            "model_ms": 0.0,
            "snapshot_cache_hit": snapshot_meta["snapshot_cache_hit"],
            "bm25_rebuilt": snapshot_meta["bm25_rebuilt"],
        },
    }
    if candidate_ids:
        # Reserve slots inside the observed union so R18 has room to admit
        # clue matches while preserving the native leading result window.
        reserve = min(_MAX_APPEND, cap - max_selected) if min_score <= 0 else 0
        base = candidate_ids[:cap - reserve]
        bridge_timeout = _env_timeout("REME_TWINWAKE_BRIDGE_TIMEOUT", 30.0)
        model_timeout = _env_timeout("REME_TWINWAKE_MODEL_TIMEOUT", 20.0)
        bridge_timing = {}
        try:
            from .twinwake_core import BridgeProcessError, BridgeTimeoutError, retrieve

            request = dict(
                schema_version=1,
                request_id=request_id,
                question=query,
                now=now.isoformat(),
                cutoff_turn=settings.visibility.cutoff_turn if settings.visibility else None,
                sources=ordered_sources,
                base_candidate_ids=base,
                limits=dict(
                    max_append=reserve,
                    max_candidates=cap,
                    max_selected=max_selected,
                    max_model_tokens=_MODEL_TOKENS,
                ),
                profile=settings.visibility.profile if settings.visibility else "short",
            )
            # Bridge preparation/finalization timeout is decoupled from selector model_timeout.
            result = await retrieve(
                request,
                select=build_selector(step, settings, request_id, model_timeout=model_timeout),
                source_hashes=ordered_hashes,
                bridge_timeout=bridge_timeout,
                timing_out=bridge_timing,
            )
            proposed, additions, from_model = (result[key] for key in (
                "candidate_source_ids", "appended_source_ids", "selected_source_ids"))
            if not (len(proposed) == len(set(proposed)) <= cap and proposed == base + additions
                    and len(additions) <= reserve and set(proposed) <= evidence.keys()
                    and len(from_model) == len(set(from_model)) <= max_selected
                    and set(from_model) <= set(proposed)):
                raise ValueError("TwinWake returned evidence outside the request limits")
            candidate_ids, appended, trace = proposed, additions, dict(result["trace"])
            trace["timing"] = {
                "prepare_ms": prepare_ms,
                "sync_ms": bridge_timing.get("sync_ms", 0.0),
                "upserted_count": bridge_timing.get("upserted_count", 0),
                "bridge_prepare_ms": bridge_timing.get("bridge_prepare_ms", 0.0),
                "bridge_finalize_ms": bridge_timing.get("bridge_finalize_ms", 0.0),
                "bridge_ms": round(
                    bridge_timing.get("sync_ms", 0.0) + bridge_timing.get("bridge_ms", 0.0), 2
                ),
                "model_ms": bridge_timing.get("model_ms", 0.0),
                "snapshot_cache_hit": snapshot_meta["snapshot_cache_hit"],
                "bm25_rebuilt": snapshot_meta["bm25_rebuilt"],
                "corpus_cache_hit": bridge_timing.get("corpus_cache_hit", False),
                "index_cache_hit": bridge_timing.get("index_cache_hit", False),
                "index_mode": bridge_timing.get("index_mode", "none"),
            }
            if trace["selection_path"] == "model" and from_model:
                selected = sorted(
                    from_model,
                    key=lambda key: is_daily_index_path(evidence[key].chunk.path, daily_dir),
                )
                card = result["card"]
            elif trace["selection_path"] == "fallback":
                step.logger.warning(
                    "TwinWake fallback request_id=%s reason=%s prepare_ms=%.1f bridge_ms=%.1f model_ms=%.1f",
                    request_id,
                    trace.get("fallback_reason"),
                    prepare_ms,
                    trace["timing"]["bridge_ms"],
                    trace["timing"]["model_ms"],
                )
        except Exception as exc:
            error_type = type(exc).__name__
            stderr_tail = getattr(exc, "stderr_tail", "") or ""
            if isinstance(exc, BridgeTimeoutError):
                fallback_reason = "bridge_timeout"
            elif isinstance(exc, BridgeProcessError):
                fallback_reason = "bridge_process_error"
            elif isinstance(exc, SelectorTimeoutError):
                fallback_reason = exc.reason
            elif isinstance(exc, SelectorCancelledError):
                fallback_reason = exc.reason
            elif isinstance(exc, ValueError):
                fallback_reason = "invalid_core_result"
            else:
                fallback_reason = "core_error"
            bridge_ms = round(
                bridge_timing.get("sync_ms", 0.0) + bridge_timing.get("bridge_ms", 0.0), 2
            )
            model_ms = bridge_timing.get("model_ms", 0.0)
            # Keep logs free of request payloads or credentials while preserving diagnostic signals.
            stderr_preview = stderr_tail[-400:] if stderr_tail else ""
            step.logger.warning(
                "TwinWake selection fallback request_id=%s reason=%s error_type=%s "
                "prepare_ms=%.1f bridge_ms=%.1f model_ms=%.1f stderr_tail=%r",
                request_id,
                fallback_reason,
                error_type,
                prepare_ms,
                bridge_ms,
                model_ms,
                stderr_preview,
            )
            trace = {
                "selection_path": "fallback",
                "fallback_reason": fallback_reason,
                "error_type": error_type,
                "model_called": None,
                "timing": {
                    "prepare_ms": prepare_ms,
                    "bridge_ms": bridge_ms,
                    "model_ms": model_ms,
                    "snapshot_cache_hit": snapshot_meta["snapshot_cache_hit"],
                    "bm25_rebuilt": snapshot_meta["bm25_rebuilt"],
                },
            }
            if stderr_preview:
                trace["stderr_tail"] = stderr_preview

    trace.setdefault("timing", {})["total_ms"] = round((monotonic() - total_start) * 1000.0, 2)

    response = step.context.response
    if details is not None:
        _, committed = step._dedupe_tool_context([evidence[key].chunk for key in selected], tool_context_id, len(selected))
        response.metadata["dedup"] = {**details, "skipped_seen": len(scored) - len(eligible),
                                      "seen_after": committed["seen_after"]}
    tz_offset_minutes = int(now.utcoffset().total_seconds() // 60) if now.utcoffset() is not None else 480
    response.answer, assembly, card = _pack(
        evidence,
        selected,
        card,
        scored,
        lambda scores: step._format_scores(scores, hybrid),
        tz_offset_minutes=tz_offset_minutes,
    )
    if not selected:
        response.metadata["empty_result"] = {
            "reason": "all_returned" if scored else "no_results",
            "message": ALL_RETURNED_MESSAGE if scored else NO_RESULTS_MESSAGE,
        }
    response.metadata.update(assembly=assembly, link_expansion={}, counts={
        "vector": len(vector), "keyword": len(keyword), "returned": len(selected), "hybrid": hybrid,
    }, results=[scored.get(key, evidence[key].chunk).model_dump(exclude_none=True, exclude={"embedding"})
                for key in selected], twinwake={
        "request_id": request_id, "candidate_capacity": cap, "candidate_source_ids": candidate_ids,
        "appended_source_ids": appended, "selected_source_ids": selected, "card": card, "trace": trace,
    })
    return response
