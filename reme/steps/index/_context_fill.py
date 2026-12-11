"""Pack ranked evidence and spend only the residual budget on expansion."""

from dataclasses import dataclass
import re

from ._section_budget import Assembly, BUDGET, count_tokens, indexed_sections
from ._source_format import join_chunk_entries
from ...utils.documents.link_expansion import render_expansion_lines


@dataclass(frozen=True)
class FillPolicy:
    seed_count: int = 5
    matched_weight: float = 1.0
    neighbor_weight: float = 1.0
    paragraph_fallback: bool = True
    links_first: bool = True
    source_weight: float = 1.0
    edge_weight: float = 1.0
    description_weight: float = 0.0
    link_share: float = 0.85
    dedupe_link_targets: bool = True


POLICY = FillPolicy(link_share=1.0)


def _clean(text):
    return "".join(text.split())


def _covers(outer, inner):
    if outer["path"] != inner["path"]:
        return False
    if not int(outer["start_line"]) <= int(inner["start_line"]) <= int(inner["end_line"]) <= int(outer["end_line"]):
        return False
    breadcrumb = inner.get("breadcrumb", "")
    evidence = inner["body"].removeprefix(breadcrumb + "\n\n") if breadcrumb else inner["body"]
    return bool(_clean(evidence)) and _clean(evidence) in _clean(outer["body"])


class _Packing:
    def __init__(self):
        self.entries = []
        self.tokens = 0
        self.link_rows = {}
        self.audit = []

    @staticmethod
    def serialize(entries, link_rows):
        pending = dict(link_rows)
        combined = []
        for entry in entries:
            block = pending.pop(entry["path"], "")
            combined.append({**entry, "link": block})
        return join_chunk_entries(combined)

    def offer(self, entries, *, link_rows=None, cap=BUDGET):
        # Every offer serializes the complete answer, with all separators and labels.
        links = self.link_rows if link_rows is None else link_rows
        tokens = count_tokens(self.serialize(entries, links))
        if tokens > cap:
            return False
        self.entries, self.link_rows, self.tokens = entries, links, tokens
        return True

    def add(self, entry, kind, *, replace_covered=False):
        key = f"{entry['path']}:{entry['start_line']}-{entry['end_line']}"
        if any(_covers(current, entry) for current in self.entries):
            self.audit.append(dict(section=key, kind=kind, status="covered"))
            return True
        covered = [i for i, current in enumerate(self.entries) if replace_covered and _covers(entry, current)]
        first = covered[0] if covered else len(self.entries)
        trial = [current for i, current in enumerate(self.entries) if i not in covered]
        trial.insert(first, entry)
        ok = self.offer(trial)
        self.audit.append(dict(section=key, kind=kind, status="packed" if ok else "budget_excluded"))
        return ok


def _paragraphs(entry):
    """Yield intact Markdown blocks with their source ranges and section title."""
    from mistletoe.block_token import Document
    from mistletoe.markdown_renderer import MarkdownRenderer

    from ...components.file_chunker.markdown_file_chunker import MarkdownFileChunker
    from ...utils.documents.markdown_parser import MARKDOWN_PARSE_LOCK

    body = entry["body"]
    breadcrumb = entry.get("breadcrumb")
    heading = entry.get("heading", "")
    if breadcrumb and body.startswith(breadcrumb + "\n\n"):
        heading = breadcrumb
        body = body.removeprefix(breadcrumb + "\n\n")
    elif heading:
        body = body.removeprefix(heading + "\n")
    lines = body.split("\n")
    start = 0
    with MARKDOWN_PARSE_LOCK, MarkdownRenderer() as renderer:
        atoms = MarkdownFileChunker._atomic_ranges(Document(body), renderer, len(lines))
        atoms = {a - 1: b for a, b in atoms}
    spans = []
    while start < len(lines):
        if not lines[start].strip():
            start += 1
            continue
        if start in atoms:
            stop = atoms[start]
        else:
            stop = start + 1
            while stop < len(lines) and lines[stop].strip() and stop not in atoms:
                stop += 1
        spans.append((start, stop))
        start = stop
    for start, stop in spans:
        text = "\n".join(lines[start:stop])
        if heading:
            # The synthesized heading belongs to the section, not its source range.
            text = f"{heading}\n{text}"
        source_start = int(entry["start_line"]) + start
        source_end = min(int(entry["end_line"]), source_start + stop - start - 1)
        if source_start <= source_end:
            yield {**entry, "start_line": str(source_start), "end_line": str(source_end), "body": text}


def _add_graph_links(packing, expansion, paths, cap):
    ranked = []
    for source_rank, path in enumerate(paths):
        for direction in ("outlinks", "inlinks"):
            for edge_rank, item in enumerate(expansion.get(path, {}).get(direction, [])):
                description = item["meta"].get("description", "")
                priority = (POLICY.source_weight / (1 + source_rank)
                            + POLICY.edge_weight / (1 + edge_rank)
                            + POLICY.description_weight * bool(description))
                ranked.append((-priority, len(ranked), path, direction, item))
    ranked.sort()
    if POLICY.dedupe_link_targets:
        seen = set()
        unique = []
        for row in ranked:
            target = row[-1]["path"]
            if target not in seen:
                unique.append(row)
                seen.add(target)
        ranked = unique

    def offer(rows, detailed):
        groups = {}
        for idx, (_, _, path, direction, item) in enumerate(rows):
            if idx not in detailed:
                item = {"path": item["path"], "meta": {}, "anchors": []}
            groups.setdefault(path, {}).setdefault(direction, []).append(item)
        rendered = {}
        for path, links in groups.items():
            text = "\n".join(render_expansion_lines(links))
            rendered[path] = re.sub(r"  \(no meta\)$", "", text, flags=re.MULTILINE)
        return packing.offer(packing.entries, link_rows=rendered, cap=cap)

    if not ranked or offer(ranked, set(range(len(ranked)))):
        return
    # Strip optional notes before discarding the lowest-ranked edges.
    while ranked and not offer(ranked, set()):
        ranked.pop()
    detailed = set()
    for index in range(len(ranked)):
        trial = detailed | {index}
        if offer(ranked, trial):
            detailed = trial

async def fill_context(file_store, hits, entries, search_filter, query, *, load_links=None):
    pairs = list(entries)
    packing = _Packing()
    direct = []
    for chunk, original in pairs:
        if not original["body"].strip():
            continue
        breadcrumb = " / ".join(chunk.metadata.get("section_path") or ())
        entry = {**original, "link": "", "breadcrumb": breadcrumb}
        direct.append((chunk, entry))
        packing.add(entry, "hit")

    # When a whole hit cannot fit, intact blocks are admissible evidence, but
    # never pretend that they are the complete original hit in source metadata.
    for _, entry in direct:
        if not any(_covers(current, entry) for current in packing.entries):
            for block in _paragraphs(entry):
                packing.add(block, "hit_block")

    expansion = {}

    async def offer_links():
        nonlocal expansion
        if load_links is None or not packing.entries or packing.tokens >= BUDGET:
            return
        delivered_paths = {entry["path"] for entry in packing.entries}
        paths = list(dict.fromkeys(entry["path"] for _, entry in direct if entry["path"] in delivered_paths))
        if paths:
            expansion = await load_links(paths)
            cap = (packing.tokens + int((BUDGET - packing.tokens) * POLICY.link_share)
                   if POLICY.links_first else BUDGET)
            _add_graph_links(packing, expansion, paths, cap)

    if POLICY.links_first:
        await offer_links()

    if packing.entries and packing.tokens < BUDGET:
        sections = await indexed_sections(file_store, hits, pairs, search_filter, query,
                                          seed_count=POLICY.seed_count)
        seeds = [(c.path, c.metadata.get("section_idx")) for c in hits[:POLICY.seed_count]]
        expansions = []
        for order, section in enumerate(sections):
            if section.source is None or not section.text.strip():
                continue
            title = section.text.partition("\n")[0]
            entry = {**section.source, "body": section.text, "link": "",
                     "heading": title if title.startswith("## ") else ""}
            path, _, index = section.key.rpartition("#")
            index = int(index)
            nearest = [(i, abs(index - idx)) for i, (p, idx) in enumerate(seeds)
                       if p == path and isinstance(idx, int) and abs(index - idx) <= 1]
            if not nearest:
                continue
            priority = max((POLICY.matched_weight if distance == 0 else POLICY.neighbor_weight) / (rank + 1)
                           for rank, distance in nearest)
            expansions.append((-priority, order, entry))
        deferred = []
        for _, _, entry in sorted(expansions):
            if not packing.add(entry, "section", replace_covered=True):
                deferred.append(entry)
        if POLICY.paragraph_fallback:
            for entry in deferred:
                for block in _paragraphs(entry):
                    packing.add(block, "section_block")

    if not POLICY.links_first:
        await offer_links()

    answer = packing.serialize(packing.entries, packing.link_rows)
    tokens = count_tokens(answer)
    if tokens > BUDGET or tokens != packing.tokens:
        raise AssertionError("Search answer violates exact token accounting")
    return Assembly(answer, tokens, packing.audit, link_expansion=expansion)
