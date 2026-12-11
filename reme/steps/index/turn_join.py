"""Deterministic turn scope over native search hits: block-cluster ordering (agg).

The native search step keeps its recall, dedup, unit merging and scoring exactly
as they are. This module only *reads* the already-fused chunks, maps every merged
output unit back to the original dialogue turns it covers, and returns the same
units in turn-cluster order:

    key = (-T, -N, -seq, session, turn_id)

* ``T`` = the highest native block score of a turn (max, nothing aggregated),
* ``N`` = the number of non-overlapping original blocks the turn covers,
* ``seq`` = the turn real chronological turn number,
* ``session`` = the dialogue file workspace-relative path,
* ``turn_id`` = ``first + (line - 1) // 2`` (two lines per original turn).

Every number is derived from the native fused chunk list plus the file name; no
retrieval score is changed, no block is dropped or duplicated, no budget, cap,
prune, tier, threshold, feature multiplier, clock fix, calendar, extra model or
final-answer call is added. The only thing that changes is the order of the units
that the native step already produced, so the rendered bodies stay byte-identical
and the block count stays the same.

Arms
----
``off`` (default) does nothing. ``agg`` reorders the units. ``stitch`` (W2/P2)
reorders them and additionally inserts the immediately previous and next turn of
the same session, in chronological order and read from the authorized source file
only. The radius is one turn on each side; REME_TURN_SCOPE_RADIUS=2 selects the
optional two turns on the same code path. Added turns never chain, the session and
its real turn range are hard limits, and no added turn is limited by a budget.
The arm is active only when it says ``stitch``.

A block whose document cannot be mapped onto an authorized dialogue file keeps
its original body and is reported in ``unmapped``; nothing outside the supplied
``paths`` mapping is ever read or added.
"""

from __future__ import annotations

import os
import re
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence

#: Ornn dialogue files encode their real turn range in the name: M01-2227-2254.
DIALOG = re.compile(r"^session/dialog/(M\d+)-(\d+)-(\d+)\.jsonl$")
#: Fallback turn range for other dialogue file stems (``...-2227-2254``).
STEM_RANGE = re.compile(r"(\d+)\s*-\s*(\d+)$")
#: ``[[session/dialog/M01-1-2.jsonl#L3-L4]]`` projection used by non-dialog notes.
REF = re.compile(r"\[\[([^\[\]#\n]+?)#L(\d+)(?:[ \t]*-[ \t]*L?(\d+))?\]\]")

ARMS = ("off", "agg", "stitch")
#: Arms implemented here: agg reorders, stitch reorders and appends W2/P2 neighbours.
IMPLEMENTED = ("agg", "stitch")
SORT_KEY = "-T,-N,-seq,session,turn_id"


# ---------------------------------------------------------------------------
# paths and turn numbering
# ---------------------------------------------------------------------------
def rel_path(path: Any) -> str:
    """Normalize a chunk path to the workspace-relative POSIX form."""
    return str(path or "").replace("\\", "/").removeprefix("./")


def turn_bounds(rel: str) -> tuple[int, int] | None:
    """Return ``(first, last)`` real turn numbers of a dialogue file, else None."""
    rel = rel_path(rel)
    match = DIALOG.fullmatch(rel)
    if match is not None:
        return int(match.group(2)), int(match.group(3))
    if not rel.endswith(".jsonl"):
        return None
    match = STEM_RANGE.search(Path(rel).stem)
    if match is None:
        return None
    first, last = int(match.group(1)), int(match.group(2))
    return (first, last) if last >= first else None


def turn_id_of(bounds: tuple[int, int], line: int) -> int:
    """Map a 1-based dialogue line to its real turn number."""
    return bounds[0] + (max(1, int(line)) - 1) // 2


def resolve_rel(rel: str | None, paths: Mapping[str, Any] | None) -> str | None:
    """Resolve a relative reference against the authorized ``rel_path => Path`` map."""
    if not rel or not paths:
        return None
    want = rel_path(rel).strip()
    norm = {rel_path(key).strip(): key for key in paths}
    if want in norm:
        return norm[want]
    want_parts = want.split("/")
    for key, original in norm.items():
        key_parts = key.split("/")
        width = min(len(want_parts), len(key_parts))
        if width and want_parts[-width:] == key_parts[-width:]:
            return original
    return None


# ---------------------------------------------------------------------------
# chunk -> original turn projection
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class Evidence:
    """One block projection onto one original turn (line span inside the turn)."""

    session: str
    turn_id: int
    seq: int
    start: int
    end: int
    score: float


def _dialog_evidence(key: str, low: int, high: int, score: float) -> list[Evidence]:
    """Project a dialogue line interval onto every turn it touches.

    A block that straddles two turns contributes to *both* turns N; it is never
    dropped from one of them.
    """
    bounds = turn_bounds(key)
    if bounds is None:
        return []
    first, last = bounds
    span_high = 2 * (last - first + 1)
    low = max(1, int(low))
    high = min(span_high, int(high))
    if high < low:
        return []
    out: list[Evidence] = []
    line = low
    while line <= high:
        turn_id = turn_id_of(bounds, line)
        turn_low = 2 * (turn_id - first) + 1
        turn_high = turn_low + 1
        out.append(Evidence(key, turn_id, turn_id, max(low, turn_low), min(high, turn_high), score))
        line = min(high, turn_high) + 1
    return out


def _ref_evidence(text: str, paths: Mapping[str, Any] | None, score: float) -> list[Evidence]:
    """Project ``[[session/dialog/...#Lx-Ly]]`` references of a non-dialog block."""
    out: list[Evidence] = []
    for match in REF.finditer(text or ""):
        key = resolve_rel(match.group(1).strip(), paths)
        if key is None:
            continue
        low = int(match.group(2))
        high = int(match.group(3) or low)
        out.extend(_dialog_evidence(key, low, max(low, high), score))
    return out


def _score_of(chunk: Any) -> float:
    try:
        return float(getattr(chunk, "score", 0.0))
    except (TypeError, ValueError):
        return 0.0


def _ident(chunk: Any) -> str:
    ident = getattr(chunk, "id", "") or ""
    if ident:
        return str(ident)
    return f"{rel_path(getattr(chunk, 'path', ''))}#{getattr(chunk, 'start_line', 0)}-{getattr(chunk, 'end_line', 0)}"


def block_evidence(chunk: Any, paths: Mapping[str, Any] | None) -> list[Evidence]:
    """All original turns a native block refers to (dialogue range + note refs)."""
    score = _score_of(chunk)
    low = int(getattr(chunk, "start_line", 1) or 1)
    high = int(getattr(chunk, "end_line", low) or low)
    key = resolve_rel(rel_path(getattr(chunk, "path", "")), paths)
    out: list[Evidence] = []
    if key is not None and turn_bounds(key) is not None:
        out.extend(_dialog_evidence(key, low, high, score))
    text = str(getattr(chunk, "text", "") or "")
    if REF.search(text):
        out.extend(_ref_evidence(text, paths, score))
    return out

# ---------------------------------------------------------------------------
# turn clusters
# ---------------------------------------------------------------------------
@dataclass
class Cluster:
    """One original turn and the non-overlapping blocks that cover it."""

    session: str
    turn_id: int
    seq: int
    T: float
    N: int
    spans: list[tuple[int, int, float]] = field(default_factory=list)
    block_ids: list[str] = field(default_factory=list)

    def key(self) -> tuple:
        return (-self.T, -self.N, -self.seq, self.session, self.turn_id)

    def row(self) -> list:
        return [self.T, self.N, self.seq, self.session, self.turn_id]


def _turn_stats(evidences: Iterable[tuple[Evidence, str]]) -> tuple[float, list[tuple[int, int, float]]]:
    """T = highest block score of the turn; N = max non-overlapping block count.

    One block covers a turn at most once, even when it carries several markers, and
    N is the maximum cardinality of a non-overlapping subset, not a score-greedy
    subset: one high-scoring whole-turn block must not eat the two single-line
    blocks that fit next to each other (T stays the whole-turn score, N is 2).
    """
    intervals: dict[str, list[int]] = {}
    tops: dict[str, float] = {}
    for evidence, ident in evidences:
        known = intervals.get(ident)
        if known is None:
            intervals[ident] = [evidence.start, evidence.end]
        else:
            known[0] = min(known[0], evidence.start)
            known[1] = max(known[1], evidence.end)
        tops[ident] = max(tops.get(ident, evidence.score), evidence.score)
    top = max(tops.values(), default=0.0)
    # Earliest-end greedy is the maximum-cardinality non-overlapping selection.
    ordered = sorted(
        ((start, end, tops[ident]) for ident, (start, end) in intervals.items()),
        key=lambda item: (item[1], item[0], -item[2]),
    )
    kept: list[tuple[int, int, float]] = []
    last = 0
    for start, end, score in ordered:
        if start > last:
            kept.append((start, end, score))
            last = end
    return top, kept


def _contained_unit(chunk: Any, units: Sequence[Any]) -> int | None:
    """Index of the smallest merged unit whose line range contains chunk."""
    path = rel_path(getattr(chunk, "path", ""))
    low = int(getattr(chunk, "start_line", 0) or 0)
    high = int(getattr(chunk, "end_line", low) or low)
    best: tuple[int, int] | None = None
    for index, unit in enumerate(units):
        if rel_path(getattr(unit, "path", "")) != path:
            continue
        unit_low = int(getattr(unit, "start_line", 0) or 0)
        unit_high = int(getattr(unit, "end_line", 0) or 0)
        if unit_low <= low and high <= unit_high:
            width = unit_high - unit_low
            if best is None or width < best[0]:
                best = (width, index)
    return None if best is None else best[1]


def cluster_turns(
    units: Sequence[Any],
    chunks: Sequence[Any],
    paths: Mapping[str, Any] | None,
) -> tuple[dict[tuple[str, int], Cluster], dict[int, list[Evidence]], list[str], dict[str, list[tuple[str, int]]]]:
    """Cluster native blocks into original turns and attach them to merged units."""
    buckets: dict[tuple[str, int], list[tuple[Evidence, str]]] = {}
    unit_evidence: dict[int, list[Evidence]] = {}
    unit_turns: dict[str, list[tuple[str, int]]] = {}
    unmapped: list[str] = []
    for chunk in chunks:
        ident = _ident(chunk)
        evidences = block_evidence(chunk, paths)
        index = _contained_unit(chunk, units)
        if not evidences:
            if ident not in unmapped:
                unmapped.append(ident)
            continue
        if index is not None:
            unit_evidence.setdefault(index, []).extend(evidences)
            seen = unit_turns.setdefault(ident, [])
            for evidence in evidences:
                pair = (evidence.session, evidence.turn_id)
                if pair not in seen:
                    seen.append(pair)
        for evidence in evidences:
            buckets.setdefault((evidence.session, evidence.turn_id), []).append((evidence, ident))
    clusters: dict[tuple[str, int], Cluster] = {}
    for (session, turn_id), items in buckets.items():
        top, spans = _turn_stats(items)
        clusters[(session, turn_id)] = Cluster(
            session=session,
            turn_id=turn_id,
            seq=turn_id,
            T=top,
            N=len(spans),
            spans=spans,
            block_ids=sorted({ident for _, ident in items}),
        )
    return clusters, unit_evidence, unmapped, unit_turns


# ---------------------------------------------------------------------------
# ordering
# ---------------------------------------------------------------------------
def order_units(
    units: Sequence[Any],
    clusters: Mapping[tuple[str, int], Cluster],
    unit_evidence: Mapping[int, list[Evidence]],
) -> tuple[list[Any], list[int]]:
    """Return the units in turn-cluster order plus the unmapped unit indices."""
    ranked: list[tuple[tuple, int, Any]] = []
    unmapped: list[int] = []
    for index, unit in enumerate(units):
        evidences = unit_evidence.get(index) or []
        best = min(
            (clusters[(e.session, e.turn_id)].key() for e in evidences if (e.session, e.turn_id) in clusters),
            default=None,
        )
        if best is None:
            unmapped.append(index)
            continue
        ranked.append((best + (int(getattr(unit, "start_line", 0) or 0),), index, unit))
    ranked.sort(key=lambda item: (item[0], item[1]))
    ordered = [unit for _, _, unit in ranked]
    ordered.extend(units[index] for index in unmapped)
    return ordered, unmapped
# ---------------------------------------------------------------------------
# adjacent-turn stitching (W2/P2)
# ---------------------------------------------------------------------------
ENV_RADIUS = "REME_TURN_SCOPE_RADIUS"
MAX_RADIUS = 2


def neighbor_radius() -> int:
    """Adjacent-turn radius for the stitch arm: 1 (default) or the optional 2."""
    raw = str(os.getenv(ENV_RADIUS, "1")).strip() or "1"
    try:
        value = int(raw)
    except ValueError:
        return 1
    return MAX_RADIUS if value >= MAX_RADIUS else 1


@dataclass
class NeighborUnit:
    """A turn appended by the stitch arm, rendered exactly like a native session unit."""

    id: str
    path: str
    start_line: int
    end_line: int
    text: str
    scores: dict = field(default_factory=dict)

    @property
    def score(self) -> float:
        return float(self.scores.get("score", 0.0))


def _best_cluster(evidences: Sequence[Evidence], clusters: Mapping[tuple[str, int], "Cluster"]) -> "Cluster | None":
    """Highest-ranked turn cluster an unit's evidences belong to."""
    found = [clusters[(e.session, e.turn_id)] for e in evidences if (e.session, e.turn_id) in clusters]
    return min(found, key=lambda cluster: cluster.key()) if found else None


def _read_lines(path: Any) -> list[str] | None:
    if isinstance(path, tuple):
        return list(path)
    try:
        return Path(str(path)).read_text(encoding="utf-8").split("\n")
    except (OSError, UnicodeDecodeError):
        return None


def _turn_range(bounds: tuple[int, int], turn_id: int) -> tuple[int, int]:
    """Dialogue line range of one turn: two lines per original turn."""
    low = 2 * (turn_id - bounds[0]) + 1
    return low, low + 1


def _merge_ranges(ranges: Iterable[tuple[int, int]]) -> list[tuple[int, int]]:
    merged: list[list[int]] = []
    for start, end in sorted(ranges):
        if merged and start <= merged[-1][1] + 1:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    return [(start, end) for start, end in merged]


def _free_segments(low: int, high: int, covered: Iterable[tuple[int, int]]) -> list[tuple[int, int]]:
    """Parts of [low, high] not already covered by a native unit (no duplication)."""
    segments: list[tuple[int, int]] = []
    cursor = low
    for start, end in covered:
        if end < cursor or start > high:
            continue
        if start > cursor:
            segments.append((cursor, start - 1))
        cursor = max(cursor, end + 1)
        if cursor > high:
            break
    if cursor <= high:
        segments.append((cursor, high))
    return segments


def _slice(paths: Mapping[str, Any] | None, session: str, low: int, high: int, cache: dict) -> str | None:
    """Original dialogue lines [low, high] of one authorized session file."""
    if session not in cache:
        target = (paths or {}).get(session)
        cache[session] = _read_lines(target) if target is not None else None
    lines = cache[session]
    if not lines or low < 1 or high > len(lines) or high < low:
        return None
    body = "".join(f"{line}\n" for line in lines[low - 1 : high])
    return body or None


def stitch_units(
    units: Sequence[Any],
    ordered: Sequence[Any],
    clusters: Mapping[tuple[str, int], Cluster],
    unit_evidence: Mapping[int, list[Evidence]],
    paths: Mapping[str, Any] | None,
    radius: int,
) -> tuple[list[Any], list[dict]]:
    """Insert the adjacent turns of every hit turn, in chronological order.

    Every hit turn contributes its own radius one/two turns on each side; those
    windows are unioned, deduplicated and merged into contiguous ranges, so a note
    whose markers land on several disconnected turns still pulls in the neighbours
    of each of those turns instead of only the outermost ones. Only the same session
    is extended, only within the session's real turn range, and an added turn never
    chains into another one. Any line a native unit already rendered is dropped, so
    the baseline bodies stay byte-identical and nothing is shown twice. Inside one
    session the output is ordered by turn (chronological), not by cluster score.
    A block that maps onto several sessions is rendered once, in the session of its
    highest-ranked turn; the other sessions still receive their requested neighbours.
    No budget, cap or threshold drops a requested turn.
    """
    if radius <= 0 or not clusters or not ordered:
        return list(ordered), []
    index_of = {id(unit): index for index, unit in enumerate(units)}
    covered: dict[str, list[tuple[int, int]]] = {}
    for unit in units:
        rel = rel_path(getattr(unit, "path", ""))
        covered.setdefault(rel, []).append(
            (int(getattr(unit, "start_line", 0) or 0), int(getattr(unit, "end_line", 0) or 0)),
        )
    covered = {rel: _merge_ranges(ranges) for rel, ranges in covered.items()}
    hit_turns = set(clusters)

    # Union of +-radius around every hit turn; the nearest hit turn is the source.
    requested: dict[tuple[str, int], tuple[int, int]] = {}
    for session, turn_id in sorted(hit_turns):
        bounds = turn_bounds(session)
        if bounds is None:
            continue
        for distance in range(1, radius + 1):
            for delta in (-distance, distance):
                candidate = turn_id + delta
                if not bounds[0] <= candidate <= bounds[1]:
                    continue
                if (session, candidate) in hit_turns:
                    continue
                source = (distance, turn_id)
                known = requested.get((session, candidate))
                if known is None or source < known:
                    requested[(session, candidate)] = source
    if not requested:
        return list(ordered), []

    by_session: dict[str, list[tuple[int, int]]] = {}
    for (session, candidate), (_distance, source) in requested.items():
        by_session.setdefault(session, []).append((candidate, source))

    cache: dict = {}
    neighbors: dict[str, list[Any]] = {}
    entries: list[dict] = []
    session_key: dict[str, tuple] = {}
    for session, items in by_session.items():
        bounds = turn_bounds(session)
        if bounds is None:
            continue
        items.sort()
        runs: list[list[tuple[int, int]]] = []
        for candidate, source in items:
            if runs and candidate == runs[-1][-1][0] + 1:
                runs[-1].append((candidate, source))
            else:
                runs.append([(candidate, source)])
        for run in runs:
            # A real source of one added turn: always within radius of that turn.
            _gap, anchor_turn, anchor = min((abs(turn - source), turn, source) for turn, source in run)
            reason = "prev" if anchor_turn < anchor else "next"
            cluster = clusters.get((session, anchor))
            score = float(cluster.T) if cluster is not None else 0.0
            if cluster is not None:
                session_key[session] = min(session_key.get(session, (float("inf"),)), cluster.key())
            low = _turn_range(bounds, run[0][0])[0]
            high = _turn_range(bounds, run[-1][0])[1]
            for start_line, end_line in _free_segments(low, high, covered.get(session, [])):
                text = _slice(paths, session, start_line, end_line, cache)
                if text is None:
                    continue
                neighbors.setdefault(session, []).append(
                    NeighborUnit(
                        id=f"{session}#{start_line}-{end_line}#{anchor}",
                        path=session,
                        start_line=start_line,
                        end_line=end_line,
                        text=text,
                        scores={"score": score},
                    ),
                )
                entries.append(
                    {
                        "session": session,
                        "turn_id": run[0][0],
                        "turns": [turn for turn, _ in run],
                        "start_line": start_line,
                        "end_line": end_line,
                        "score": score,
                        "reason": reason,
                        "from_turn": anchor,
                        "from_turns": sorted({source for _, source in run}),
                    },
                )

    hits: dict[str, list[tuple[int, Any]]] = {}
    trailing: list[Any] = []
    for unit in ordered:
        index = index_of.get(id(unit))
        evidences = unit_evidence.get(index) or [] if index is not None else []
        cluster = _best_cluster(evidences, clusters)
        if cluster is None:
            trailing.append(unit)
            continue
        # Sort a unit by the dialogue line it covers, not by its own file offset, so a
        # note block lands where its referenced turn is.
        line = min(
            (evidence.start for evidence in evidences if evidence.session == cluster.session),
            default=int(getattr(unit, "start_line", 0) or 0),
        )
        hits.setdefault(cluster.session, []).append((line, unit))
        session_key[cluster.session] = min(session_key.get(cluster.session, (float("inf"),)), cluster.key())

    result: list[Any] = []
    for session in sorted(session_key, key=lambda name: (session_key[name], name)):
        group = list(hits.get(session, []))
        group.extend((int(getattr(unit, "start_line", 0) or 0), unit) for unit in neighbors.get(session, []))
        group.sort(key=lambda item: (item[0], int(getattr(item[1], "start_line", 0) or 0)))
        result.extend(unit for _, unit in group)
    result.extend(trailing)
    entries.sort(key=lambda entry: (entry["session"], entry["start_line"]))
    return result, entries

# ---------------------------------------------------------------------------
# per-question scope (ContextVar: one task, one question, no global state)
# ---------------------------------------------------------------------------
@dataclass
class Scope:
    """Per-question turn scope: the arm, the authorized paths and its call records."""

    arm: str
    paths: Mapping[str, Any]
    calls: list[dict] = field(default_factory=list)
    radius: int = 1

    @property
    def active(self) -> bool:
        return self.arm in IMPLEMENTED


#: Current question's scope; a concurrent question in another task sees its own.
_SCOPE: ContextVar[Scope | None] = ContextVar("reme_turn_scope", default=None)


@dataclass
class TurnScope:
    """Result of one turn-scoped ordering: ordered units plus the audit record."""

    arm: str
    units: list[Any]
    agg_units: list[Any]
    native_units: list[Any]
    chunks: list[Any]
    clusters: list[Cluster]
    order: list[str]
    native_order: list[str]
    unmapped: list[str]
    neighbors: list[dict]
    active: bool
    query: str = ""
    radius: int = 1

    def record(
        self,
        sent_body: str,
        *,
        render: Callable[[Sequence[Any]], str] | None = None,
    ) -> dict | None:
        """Append this call's audit record to the current question's scope."""
        return record(self, sent_body, render=render)


def _arm_value(arm: Any) -> str:
    value = str(arm or "").strip().lower()
    return value if value in ARMS else "off"


@contextmanager
def turn_scope(arm: Any, paths: Mapping[str, Any] | None, *, radius: int | None = None):
    """Bind one question's turn scope for the duration of the block.

    with turn_scope("agg", paths) as scope:
        ...  # search calls inside this task append to scope.calls

    paths is the authorized rel_path => Path mapping of the cutoff view; the search
    hook only maps the blocks inside it and never scans or adds anything else.
    """
    scope = Scope(arm=_arm_value(arm), paths=dict(paths or {}), radius=neighbor_radius() if radius is None else radius)
    token = _SCOPE.set(scope)
    try:
        yield scope
    finally:
        _SCOPE.reset(token)


def current() -> Scope | None:
    """The scope bound to the calling task, if any."""
    return _SCOPE.get()


def active() -> bool:
    """True when the current task runs an aggregating or stitching arm."""
    scope = _SCOPE.get()
    return scope is not None and scope.active


def _native(arm: str, merged: list[Any], fused: list[Any], query: str, radius: int = 1) -> TurnScope:
    native_order = [_ident(chunk) for chunk in fused]
    return TurnScope(
        arm=arm,
        units=merged,
        agg_units=list(merged),
        radius=radius,
        native_units=list(merged),
        chunks=fused,
        clusters=[],
        order=native_order,
        native_order=native_order,
        unmapped=[],
        neighbors=[],
        active=False,
        query=query,
    )


def scoped(
    units: Sequence[Any],
    chunks: Sequence[Any] | None = None,
    query: str = "",
    paths: Mapping[str, Any] | None = None,
) -> TurnScope:
    """Order the native units by original turn clusters for the current question.

    units are the merged output units of the native step, chunks the raw fused
    blocks behind them (defaults to units). The ordering is a permutation only: no
    body, no score and no block is changed, dropped or added.
    """
    merged = list(units or [])
    fused = list(chunks) if chunks is not None else list(merged)
    scope = _SCOPE.get()
    arm = scope.arm if scope is not None else "off"
    radius = scope.radius if scope is not None else 1
    authorized = paths if paths is not None else (scope.paths if scope is not None else {})
    if arm not in IMPLEMENTED or not merged:
        return _native(arm, merged, fused, query, radius)
    clusters, unit_evidence, unmapped_ids, _unit_turns = cluster_turns(merged, fused, authorized)
    ordered, _unmapped = order_units(merged, clusters, unit_evidence)
    units = ordered
    neighbors: list[dict] = []
    if arm == "stitch":
        units, neighbors = stitch_units(merged, ordered, clusters, unit_evidence, authorized, radius)
    return TurnScope(
        arm=arm,
        units=units,
        agg_units=list(ordered),
        radius=radius,
        native_units=list(merged),
        chunks=fused,
        clusters=sorted(clusters.values(), key=lambda cluster: cluster.key()),
        order=[_ident(unit) for unit in units],
        native_order=[_ident(chunk) for chunk in fused],
        unmapped=unmapped_ids,
        neighbors=neighbors,
        active=True,
        query=query,
    )


def record(
    scope: TurnScope,
    sent_body: str,
    *,
    render: Callable[[Sequence[Any]], str] | None = None,
) -> dict | None:
    """Append one audit record (native baseline vs turn-scoped vs actually sent).

    Returns the record, or None when the scope is not active. The record carries the
    native block IDs and their scores, the native and turn-scoped orderings, both
    rendered bodies, the actually sent body, the turn table with its sort key and
    the neighbour turns, so a later run can compare the two outputs block by block.
    """
    if not scope.active:
        return None
    parent = _SCOPE.get()
    native_body = render(scope.native_units) if render is not None else ""
    agg_body = render(scope.agg_units) if render is not None else ""
    stitch_body = render(scope.units) if render is not None and scope.arm == "stitch" else ""
    blocks = [
        {
            "id": _ident(chunk),
            "path": rel_path(getattr(chunk, "path", "")),
            "start_line": int(getattr(chunk, "start_line", 0) or 0),
            "end_line": int(getattr(chunk, "end_line", 0) or 0),
            "score": _score_of(chunk),
        }
        for chunk in scope.chunks
    ]
    entry = {
        "call": len(parent.calls) + 1 if parent is not None else 1,
        "arm": scope.arm,
        "query": scope.query,
        "blocks": blocks,
        "scores": {block["id"]: block["score"] for block in blocks},
        "native_order": scope.native_order,
        "sent_order": [_ident(unit) for unit in scope.units],
        "native_body": native_body,
        "agg_body": agg_body,
        "stitch_body": stitch_body,
        "sent_body": sent_body,
        "radius": scope.radius,
        "turns": [
            {
                "session": cluster.session,
                "turn_id": cluster.turn_id,
                "seq": cluster.seq,
                "T": cluster.T,
                "N": cluster.N,
                "blocks": cluster.block_ids,
                "spans": [list(span) for span in cluster.spans],
            }
            for cluster in scope.clusters
        ],
        "sort": {"key": SORT_KEY, "rows": [cluster.row() for cluster in scope.clusters]},
        "neighbors": scope.neighbors,
        "unmapped": scope.unmapped,
        "counts": {
            "blocks": len(blocks),
            "turns": len(scope.clusters),
            "unmapped": len(scope.unmapped),
            "neighbors": len(scope.neighbors),
            "stitched_blocks": len(scope.neighbors),
            "native_chars": len(native_body),
            "agg_chars": len(agg_body),
            "stitch_chars": len(stitch_body),
            "sent_chars": len(sent_body or ""),
        },
    }
    if parent is not None:
        parent.calls.append(entry)
    return entry
