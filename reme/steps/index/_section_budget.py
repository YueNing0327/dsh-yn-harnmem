"""Section quotas applied after retrieval and before prompt assembly."""

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from functools import lru_cache
import re

from . import turn_join
from ._source_format import join_chunk_entries

BUDGET = 4500
LIST_CAP = 700
SECTION_CAP = 1200
_LOW_COVERAGE_CAP = 900
_LOW_LIST_COVERAGE_CAP = 550
_LIST_HEADING = re.compile(r"清单|索引|目录|\b(?:checklist|index|contents|list)\b", re.I)
_LIST_ROW = re.compile(r"^\s*(?:[-+*]\s+|\d+[.)、]\s*|\|)")
_HEADING = re.compile(r"^\s*(#{1,6})\s+")


@dataclass(frozen=True)
class Section:
    key: str
    text: str
    is_list: bool | None = None
    hits: int = 0
    total: int = 0
    evidence: tuple[str, ...] = ()
    expanded: bool = True
    render: Callable[[str], str] = str
    source: dict[str, str] | None = None


@dataclass(frozen=True)
class Assembly:
    body: str
    tokens: int
    sections: list[dict]
    full_body: str = ""
    link_expansion: dict[str, dict] = field(default_factory=dict)


@lru_cache(maxsize=1)
def _encoding():
    import tiktoken

    return tiktoken.get_encoding("cl100k_base")


def count_tokens(text: str) -> int:
    return len(_encoding().encode_ordinary(text))


def is_list_section(text: str) -> bool:
    """Recognize index headings, compact list runs and heading-led indexes."""
    lines = [line for line in text.split("\n") if line.strip()]
    if not lines:
        return False
    levels = [len(match[1]) for line in lines if (match := _HEADING.match(line))]
    if _LIST_HEADING.search(lines[0]) and (levels or len(lines[0]) <= 90):
        return True
    rows = [bool(_LIST_ROW.match(line)) for line in lines]
    adjacent = sum(left and right for left, right in zip(rows, rows[1:]))
    mean_width = sum(len(line) for line in lines) / len(lines)
    if any(re.fullmatch(r"[0-9]+ note[(]s[)] today[.]", line.strip()) for line in lines[:4]):
        return True
    heading_jump = any(abs(a - b) > 1 for a, b in zip(levels, levels[1:]))
    return (sum(rows) >= 3 and adjacent >= 2 and sum(rows) / len(lines) >= 0.5 and mean_width <= 85
            and max(map(len, lines)) <= 120) or (
        len(levels) >= 4 and not heading_jump and mean_width <= 80 and len(levels) / len(lines) >= 0.45
    )


def _excerpt(section: Section, limit: int, count: Callable[[str], int], *, force: bool) -> tuple[str, int]:
    text = section.text
    if not force and count(text) <= limit:
        return text, 0
    lines = text.split("\n")
    if len(lines) < 2:
        marker = f"[… 省略 {len(text)} 字 …]"
        return (marker if count(marker) <= limit else ""), len(text)

    def render(selected: set[int]) -> tuple[str, int]:
        parts = []
        omitted = 0
        start = 0
        while start < len(lines):
            if start in selected:
                parts.append(lines[start])
                start += 1
                continue
            stop = start + 1
            while stop < len(lines) and stop not in selected:
                stop += 1
            size = sum(map(len, lines[start:stop])) + max(0, stop - start - 1)
            omitted += size
            parts.append(f"[… 省略 {size} 字 …]")
            start = stop
        return "\n".join(parts), omitted

    selected = set()
    content = [i for i, line in enumerate(lines) if line.strip()]
    evidence = {line.strip() for snippet in section.evidence for line in snippet.split("\n") if line.strip()}
    matches = [i for i in content if lines[i].strip() in evidence]
    # Keep the heading/table header, conclusion and intact matched lines before filling from both ends.
    priorities = [0, len(lines) - 1, *matches]
    if len(lines) > 2 and _LIST_ROW.match(lines[0]) and set(lines[1].strip()) <= set("|-: "):
        priorities.insert(1, 1)
    left, right = 1, len(lines) - 2
    while left <= right:
        priorities.extend((left, right))
        left += 1
        right -= 1
    original_content = set(content)
    for index in dict.fromkeys(priorities):
        candidate = selected | {index}
        if force and original_content <= candidate:
            continue
        body, _ = render(candidate)
        if count(body) <= limit:
            selected = candidate
    body, omitted = render(selected)
    return (body if count(body) <= limit else ""), omitted


def pack_sections(sections: Iterable[Section], count: Callable[[str], int], *, tail_only: bool = False) -> Assembly:
    """Pack ranked sections. The default preserves the historical quota benchmark."""
    if tail_only:
        return _pack_tail(sections, count)
    pieces: list[str] = []
    audit: list[dict] = []
    for section in sections:
        text = section.text.strip("\n")
        if not text.strip():
            continue
        listing = is_list_section(text) if section.is_list is None else section.is_list
        coverage = min(1.0, section.hits / section.total) if section.total else 0.0
        if listing:
            cap = LIST_CAP if coverage > 0.5 else _LOW_LIST_COVERAGE_CAP
        else:
            cap = SECTION_CAP if coverage > 0.5 else _LOW_COVERAGE_CAP
        def cost(body: str) -> int:
            return count(section.render(body))

        token_count = cost(text)
        body, omitted = _excerpt(section, cap, cost, force=listing and section.expanded)
        rendered = section.render(body) if body else ""
        candidate = "\n\n".join([*pieces, rendered])
        event = dict(section=section.key, is_list=listing, coverage=coverage, cap=cap,
                     original_tokens=token_count, omitted_chars=omitted, packed_tokens=0, status="skipped")
        audit.append(event)
        if not rendered or count(candidate) > BUDGET:
            continue
        pieces.append(rendered)
        event.update(packed_tokens=count(rendered), status="packed")
    body = "\n\n".join(pieces)
    return Assembly(body, count(body), audit)


def _pack_tail(sections: Iterable[Section], count: Callable[[str], int]) -> Assembly:
    rendered = [(section, section.render(section.text)) for section in sections if section.text.strip()]
    full = "\n\n".join(body for _, body in rendered).strip()
    encoded = _encoding().encode_ordinary(full)
    if len(encoded) <= BUDGET:
        body = full
    else:
        # Ignore a partial UTF-8 character at the last token. Re-encoding the
        # decoded prefix can change token boundaries, so count the actual output.
        end = BUDGET
        while True:
            body = _encoding().decode_bytes(encoded[:end]).decode("utf-8", errors="ignore").rstrip()
            body = _keep_atomic_blocks(full, body)
            if count(body) <= BUDGET:
                break
            end -= 1
    remaining = len(body)
    audit = []
    for section, text in rendered:
        kept = min(len(text), max(0, remaining))
        status = "packed" if kept == len(text) else "tail_cut" if kept else "skipped"
        audit.append(dict(section=section.key, original_tokens=count(text), packed_tokens=count(text[:kept]),
                          omitted_chars=len(text) - kept, status=status))
        remaining -= len(text) + 2
    return Assembly(body, count(body), audit, full)


def _keep_atomic_blocks(full: str, prefix: str) -> str:
    """Move a cut inside a Markdown table or code block to its beginning."""
    from mistletoe.block_token import Document
    from mistletoe.markdown_renderer import MarkdownRenderer

    from ...components.file_chunker.markdown_file_chunker import MarkdownFileChunker
    from ...utils.documents.markdown_parser import MARKDOWN_PARSE_LOCK

    line_ends = [0, *(match.end() for match in re.finditer("\n", full)), len(full)]
    with MARKDOWN_PARSE_LOCK, MarkdownRenderer() as renderer:
        document = Document(full)
        final_line = len(full.split("\n"))
        for start, stop in MarkdownFileChunker._atomic_ranges(document, renderer, final_line):
            if line_ends[start - 1] < len(prefix) < len(full[:line_ends[stop]].rstrip("\n")):
                return full[:line_ends[start - 1]].rstrip()
    return prefix


# Project indexed Markdown sections into the two-line units turn_join already
# accepts. Text always comes from the index, and source ranges stay in Markdown.
@dataclass(frozen=True)
class _TurnUnit:
    path: str
    start_line: int
    end_line: int
    text: str
    score: float
    id: str


async def indexed_sections(file_store, hits, entries, search_filter, query="", *, seed_count=3):
    """Resolve ranked seed chunks into ordered sections and their neighbours."""
    seeds = hits[:seed_count]
    entries = list(entries)
    paths = list(dict.fromkeys(c.path for c in seeds if isinstance(c.metadata.get("section_idx"), int)))
    indexed = getattr(file_store, "file_chunks", None)
    nodes = await file_store.get_nodes(paths) if paths and indexed and not search_filter else []
    grouped = {}
    for node in nodes:
        groups = grouped.setdefault(node.path, {})
        for cid in node.chunk_ids:
            chunk = indexed.get(cid)
            if chunk is not None and chunk.path == node.path:
                index = chunk.metadata.get("section_idx")
                if isinstance(index, int):
                    groups.setdefault(index, []).append(chunk)

    by_id = {chunk.id: entry for chunk, entry in entries}
    by_path = {}
    hits_by_section = {}
    for chunk in seeds:
        entry = by_id.get(chunk.id)
        index = chunk.metadata.get("section_idx")
        if entry is not None and index in grouped.get(chunk.path, {}):
            by_path.setdefault(chunk.path, entry)
            hits_by_section.setdefault((chunk.path, index), {})[chunk.id] = chunk

    near = {}
    for path, index in hits_by_section:
        near.setdefault(path, set()).update((index - 1, index, index + 1))
    virtual_paths = {}
    projected = {}
    positions = {}
    for ordinal, (path, entry) in enumerate(by_path.items()):
        groups = grouped[path]
        indices = sorted(groups)
        virtual = f"markdown/doc{ordinal:03d}-1-{indices[-1] + 1}.jsonl"
        lines = []
        for index in range(indices[-1] + 1):
            chunks = groups.get(index)
            if not chunks or index not in near[path]:
                lines.extend(("", ""))
                continue
            # Only the adapter's position is virtual. Original chunks supply
            # the source lines, title and evidence used in the output renderer.
            parts = []
            previous_end = 0
            for member in chunks:
                breadcrumb = " / ".join(member.metadata.get("section_path") or ())
                text = member.text.removeprefix(breadcrumb + "\n\n") if breadcrumb else member.text
                gap = max(0, member.start_line - previous_end)
                parts.append(("\n" * gap if parts else "") + text)
                previous_end = member.end_line
            content = "".join(parts)
            metadata = chunks[0].metadata
            title = (metadata.get("section_path") or [""])[-1]
            heading = f"## {title}" if title else ""
            body = f"{heading}\n{content}" if heading else content
            lines.extend((heading, ""))
            matched = hits_by_section.get((path, index), {})
            source = {**entry, "start_line": str(chunks[0].start_line), "end_line": str(chunks[-1].end_line),
                      "link": entry.get("link", "") if matched else ""}
            if matched:
                source["score"] = by_id[next(iter(matched))].get("score", "")
            positions[(path, index)] = virtual, index
            projected[(virtual, index)] = Section(f"{path}#{index}", body, is_list=metadata.get("is_list_section"),
                                                  hits=len(matched), total=len(chunks),
                                                  evidence=tuple(c.text for c in matched.values()),
                                                  render=_entry_renderer(source), source=source)
        virtual_paths[virtual] = tuple(lines)

    units, blocks = [], []
    seen = set()
    for chunk in seeds:
        key = (chunk.path, chunk.metadata.get("section_idx"))
        if key not in positions:
            continue
        path, index = positions[key]
        first = 2 * index + 1
        block = _TurnUnit(path, first, first + 1, "", chunk.score, chunk.id)
        blocks.append(block)
        if key not in seen:
            seen.add(key)
            units.append(_TurnUnit(path, first, first + 1, "", chunk.score, projected[(path, index)].key))

    with turn_join.turn_scope("stitch", virtual_paths, radius=1):
        joined = turn_join.scoped(units, blocks, query)
    ordered = dict.fromkeys((unit.path, index) for unit in joined.units
                            for index in range((unit.start_line - 1) // 2, (unit.end_line - 1) // 2 + 1))
    sections = [projected[key] for key in ordered if key in projected]
    expanded = {section.key for section in sections}
    for chunk, entry in entries:
        key = f"{chunk.path}#{chunk.metadata.get('section_idx')}"
        if key not in expanded:
            sections.append(Section(f"{chunk.path}:{chunk.start_line}-{chunk.end_line}", entry["body"],
                                    expanded=False, render=_entry_renderer(entry)))
    return sections


async def assemble_search_context(file_store, hits, entries, search_filter, query, *, load_links=None):
    """Pack complete ranked evidence before offering residual space to expansions."""
    from ._context_fill import fill_context

    return await fill_context(file_store, hits, entries, search_filter, query, load_links=load_links)


def _entry_renderer(entry):
    return lambda body: join_chunk_entries([{**entry, "body": body}])