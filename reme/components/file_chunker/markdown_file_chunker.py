"""Markdown chunks bounded by sections, with source lines and atomic blocks."""

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml
from pydantic import ValidationError

from .default_file_chunker import DefaultFileChunker, InvalidEncodingPolicy
from ...core.registry import R
from ...schema import FileChunk, FileFrontMatter, FileNode
from ...utils.documents.markdown_parser import MARKDOWN_PARSE_LOCK, markdown_file_links
from ...utils.documents.wikilink_handler import WikilinkHandler

_LIST_HEADING = re.compile(r"清单|索引|目录|\b(?:checklist|index|contents|list)\b", re.IGNORECASE)
_SENTENCE_END = re.compile(r"[。！？；]")
_LONG_CHUNK_THRESHOLD = 600
_ATX_HEADING_RE = re.compile(r"^ {0,3}#{1,6}(?:[ \t]+|$)")
_SETEXT_HEADING_RE = re.compile(r"^ {0,3}(?:=+|-+)[ \t]*$")
_FENCE_RE = re.compile(r"^ {0,3}(\x60{3,}|~{3,})")


@dataclass
class Section:
    """One contiguous region between headings. Indices are zero-based per file."""

    headings: tuple[str, ...] = ()
    blocks: list[Any] = field(default_factory=list)
    heading_line: int = 0


@R.register("markdown")
class MarkdownFileChunker(DefaultFileChunker):
    """Pack source text into character-bounded chunks within a Markdown section."""

    def __init__(
        self,
        encoding: str = "utf-8",
        chunk_byte_size: int = 10000,
        embed_toc: bool = True,
        max_ast_sections: int | None = 100,
        include_frontmatter_in_metadata: bool = False,
        include_frontmatter_keys_in_metadata: list[str] | None = None,
        *,
        chunk_char_size: int = 250,
        invalid_encoding_policy: InvalidEncodingPolicy = "replace",
        **kwargs,
    ):
        super().__init__(
            encoding=encoding,
            invalid_encoding_policy=invalid_encoding_policy,
            chunk_byte_size=chunk_byte_size,
            **kwargs,
        )
        self.embed_toc = embed_toc
        self.chunk_char_size = min(250, max(1, chunk_char_size))
        self.max_ast_sections = max(0, max_ast_sections) if max_ast_sections is not None else None
        self.include_frontmatter_in_metadata = include_frontmatter_in_metadata
        self.include_frontmatter_keys_in_metadata = list(include_frontmatter_keys_in_metadata or [])

    def _chunk_sync(self, file_path: Path, rel_path: str) -> tuple[FileNode, list[FileChunk]]:
        text = self._read_text_for_indexing(file_path)
        front_matter, content, line_offset = self._parse_front_matter(text)

        chunks: list[FileChunk] = []
        if content.strip():
            limit = self.max_ast_sections
            if limit is not None and self._count_sections(content, stop_after=limit) > limit:
                self.logger.info(f"Markdown AST skipped for {rel_path}: sections>{limit}; using plain-text chunking")
                chunks = self._chunk_plain_text(content, rel_path, line_offset)
            else:
                from mistletoe.block_token import Document
                from mistletoe.markdown_renderer import MarkdownRenderer

                with MARKDOWN_PARSE_LOCK, MarkdownRenderer() as renderer:
                    chunks = self._chunk_sections(content, Document(content), renderer, rel_path, line_offset)
            if self.include_frontmatter_in_metadata:
                chunk_metadata = self._chunk_metadata(
                    front_matter,
                    allow_keys=self.include_frontmatter_keys_in_metadata or None,
                )
                for chunk in chunks:
                    chunk.metadata = {**chunk_metadata, **chunk.metadata}

        links = WikilinkHandler.extract_links(content, rel_path) if content else []
        seen_links = {(link.target_path, link.target_anchor) for link in links}
        for link in markdown_file_links(content, rel_path):
            if (link.target_path, link.target_anchor) not in seen_links:
                links.append(link)
                seen_links.add((link.target_path, link.target_anchor))

        FileChunk.assign_content_ids(chunks)
        node = FileNode(
            path=rel_path,
            st_mtime=file_path.stat().st_mtime,
            chunk_ids=[chunk.id for chunk in chunks],
            links=links,
            front_matter=front_matter,
        )
        return node, chunks

    @staticmethod
    def _count_sections(content: str, stop_after: int | None = None) -> int:
        """Count block-level ATX/Setext headings without building a Markdown AST.

        Fenced code content is ignored. When ``stop_after`` is set, return as
        soon as the count exceeds it because the caller only needs to choose
        between AST and plain-text chunking.
        """
        count = 0
        fence_char = ""
        fence_length = 0
        previous_text = False

        line_start = 0
        while line_start <= len(content):
            newline = content.find("\n", line_start)
            if newline < 0:
                line = content[line_start:]
            else:
                line = content[line_start:newline]
            if line.endswith("\r"):
                line = line[:-1]

            fence_match = _FENCE_RE.match(line)
            if fence_match:
                marker = fence_match.group(1)
                if not fence_char:
                    fence_char = marker[0]
                    fence_length = len(marker)
                elif marker[0] == fence_char and len(marker) >= fence_length and not line[fence_match.end() :].strip():
                    fence_char = ""
                    fence_length = 0
                previous_text = False
            elif not fence_char:
                is_atx = _ATX_HEADING_RE.match(line) is not None
                is_setext = previous_text and _SETEXT_HEADING_RE.match(line) is not None
                if is_atx or is_setext:
                    count += 1
                    if stop_after is not None and count > stop_after:
                        return count
                previous_text = bool(line.strip()) and not is_atx and not is_setext

            if newline < 0:
                break
            line_start = newline + 1

        return count

    def _chunk_plain_text(self, content: str, path: str, line_offset: int) -> list[FileChunk]:
        """Use inherited byte chunking while preserving original Markdown lines."""
        chunks = self.chunk_content(content, path, parse_links=True)
        if line_offset:
            for chunk in chunks:
                chunk.start_line += line_offset
                chunk.end_line += line_offset
        return chunks

    @staticmethod
    def _parse_front_matter(text: str) -> tuple[FileFrontMatter, str, int]:
        """Parse YAML frontmatter, returning the number of removed source lines.

        Invalid YAML is ignored so a single bad frontmatter block does not
        prevent indexing the markdown body.
        """
        lines = text.split("\n")
        if not lines or lines[0].strip() != "---":
            return FileFrontMatter(), text, 0

        close_idx = next((i for i, line in enumerate(lines[1:], 1) if line.strip() == "---"), None)
        if close_idx is None:
            return FileFrontMatter(), text, 0

        front_matter = FileFrontMatter()
        try:
            data = yaml.safe_load("\n".join(lines[1:close_idx]).strip()) or {}
            if isinstance(data, dict):
                front_matter = FileFrontMatter(**data)
        except (yaml.YAMLError, TypeError, ValidationError):
            front_matter = FileFrontMatter()

        return front_matter, "\n".join(lines[close_idx + 1 :]), close_idx + 1

    @staticmethod
    def _chunk_metadata(
        front_matter: FileFrontMatter,
        allow_keys: list[str] | None = None,
    ) -> dict:
        """Expose frontmatter fields on chunks so search filters can match them.

        ``allow_keys`` (when non-empty) restricts the output to that subset of
        field names; absent or empty means "all fields with non-empty values".
        """
        dumped = front_matter.model_dump(mode="json")
        filtered = dumped if not allow_keys else {k: dumped.get(k) for k in allow_keys if k in dumped}
        return {key: value for key, value in filtered.items() if value not in (None, "")}

    @staticmethod
    def _sections(document, renderer) -> list[Section]:
        from mistletoe.block_token import Heading, SetextHeading

        sections = [Section()]
        headings: list[tuple[int, str]] = []
        for block in document.children or []:
            if isinstance(block, (Heading, SetextHeading)) and block.level <= 3:
                while headings and headings[-1][0] >= block.level:
                    headings.pop()
                title = renderer.render(block).split("\n", 1)[0]
                if isinstance(block, Heading):
                    title = re.sub(r"\s+#+\s*$", "", title.lstrip().lstrip("#")).strip()
                headings.append((block.level, title))
                heading_path = tuple(heading for _, heading in headings)
                if block.level == 1 and len(sections) == 1 and not sections[0].blocks:
                    sections[0] = Section(heading_path, heading_line=block.line_number)
                else:
                    sections.append(Section(heading_path, heading_line=block.line_number))
            else:
                sections[-1].blocks.append(block)
        return sections

    @staticmethod
    def _atomic_ranges(block, renderer, end_line: int):
        """Find code/table spans including ones nested in lists and blockquotes."""
        from mistletoe.block_token import BlockCode, CodeFence, Table

        # 待替换规则：过渡期表格与代码块整块不切。改成 600 字软上限后需全量重切索引。
        if isinstance(block, (BlockCode, CodeFence, Table)):
            start = block.line_number
            rendered_lines = renderer.render(block).rstrip("\n").count("\n") + 1
            yield start, min(start + rendered_lines - 1, end_line)
            return
        for child in getattr(block, "children", None) or ():
            yield from MarkdownFileChunker._atomic_ranges(child, renderer, end_line)

    @staticmethod
    def _line_parts(line: str, cap: int):
        """Prefer sentence ends and use a hard character cut for long sentences."""
        start = 0
        while len(line) - start > cap:
            cut = start + cap
            ends = list(_SENTENCE_END.finditer(line, start, cut))
            if ends:
                cut = ends[-1].end()
            yield line[start:cut]
            start = cut
        yield line[start:]

    def _chunk_sections(self, content, document, renderer, path, line_offset) -> list[FileChunk]:
        from mistletoe.block_token import List, Table
        from mistletoe.markdown_renderer import BlankLine

        lines = content.split("\n")
        chunks: list[FileChunk] = []
        sections = self._sections(document, renderer)
        cap = self.chunk_char_size
        for index, section in enumerate(sections):
            blocks = [block for block in section.blocks if not isinstance(block, BlankLine)]
            if not blocks:
                continue
            end_line = sections[index + 1].heading_line - 1 if index + 1 < len(sections) else len(lines)
            first_line = blocks[0].line_number
            while end_line >= first_line and not lines[end_line - 1].strip():
                end_line -= 1
            is_list_section = bool(section.headings and _LIST_HEADING.search(section.headings[-1]))
            is_list_section |= 2 * sum(isinstance(block, (List, Table)) for block in blocks) >= len(blocks)
            metadata = {
                "section_idx": index,
                "section_path": list(section.headings),
                "is_list_section": is_list_section,
            }
            atomic = dict(
                pair
                for block in blocks
                for pair in self._atomic_ranges(block, renderer, end_line)
            )
            breadcrumb = " / ".join(section.headings) if self.embed_toc else ""
            current = ""
            start = end = first_line

            def flush():
                nonlocal current
                text = current.rstrip("\n")
                if text.strip():
                    # Add the section breadcrumb only if it fits in the remaining budget.
                    if breadcrumb and len(breadcrumb) + 2 + len(text) <= cap:
                        text = f"{breadcrumb}\n\n{text}"
                    chunks.append(FileChunk(
                        path=path,
                        start_line=start + line_offset,
                        end_line=end + line_offset,
                        text=text,
                        metadata={**metadata, "is_oversized": len(text) > _LONG_CHUNK_THRESHOLD},
                    ))
                current = ""

            line_number = first_line
            while line_number <= end_line:
                last_line = atomic.get(line_number, line_number)
                text = "\n".join(lines[line_number - 1 : last_line])
                if line_number in atomic:
                    parts = (text,)
                else:
                    parts = self._line_parts(text, cap)
                for part in parts:
                    if not part.strip():
                        continue
                    gap = "\n" * (line_number - end) if current else ""
                    if current and (not gap or len(current) + len(gap) + len(part) > cap):
                        flush()
                        gap = ""
                    if not current:
                        start = line_number
                    current += gap + part
                    end = last_line
                line_number = last_line + 1
            flush()
        return chunks
