"""Tests for MarkdownFileChunker (markdown parser + wikilink extraction).

Wikilink convention here is strict: targets are taken literally, no
short-form basename search, no implicit ``.md``, no folder-note
expansion. ``lint:dangling`` handles validation; the parser is just
a markdown-to-FileNode transformer.
"""

# pylint: disable=protected-access

from contextlib import chdir as temp_chdir
import asyncio
import os
import tempfile
from unittest.mock import patch

import pytest

from reme.components.file_chunker import DefaultFileChunker, MarkdownFileChunker
from reme.utils.files.file_version import FileChangedError


def _write_md(tmpdir: str, name: str, body: str) -> str:
    """Drop a markdown file under tmpdir, return its relative path (matches cwd)."""
    if "/" in name:
        os.makedirs(os.path.join(tmpdir, os.path.dirname(name)), exist_ok=True)
    with open(os.path.join(tmpdir, name), "w", encoding="utf-8") as f:
        f.write(body)
    return name


@pytest.mark.asyncio
async def test_chunk_keeps_pre_read_mtime_when_source_changes(tmp_path, monkeypatch):
    """A concurrent write must remain visible to the next filesystem scan."""
    monkeypatch.chdir(tmp_path)
    path = tmp_path / "changing.md"
    path.write_text("", encoding="utf-8")
    os.utime(path, (1000, 1000))
    chunker = MarkdownFileChunker()

    original_read = chunker._read_text_for_indexing

    def read_then_finish_write(_path):
        path.write_text("Completed memory note.", encoding="utf-8")
        os.utime(path, (2000, 2000))
        return ""

    monkeypatch.setattr(chunker, "_read_text_for_indexing", read_then_finish_write)
    with pytest.raises(FileChangedError):
        await chunker.chunk("changing.md")

    monkeypatch.setattr(chunker, "_read_text_for_indexing", original_read)
    node, chunks = await chunker.chunk("changing.md")

    assert node.st_mtime == 2000
    assert "Completed memory note." in "\n".join(chunk.text for chunk in chunks)


@pytest.mark.asyncio
async def test_parse_empty_file():
    """An empty .md → FileNode, no chunks, no links."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        path = _write_md(tmp, "x.md", "")
        chunker = MarkdownFileChunker()
        node, chunks = await chunker.chunk(path)
        assert node.path == "x.md"
        assert chunks == []
        assert node.links == []


@pytest.mark.asyncio
async def test_invalid_utf8_is_replaced_without_modifying_source():
    """Bad source bytes degrade the derived index but remain untouched on disk."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        source = b"# valid\ncontent before \xcd content after\n"
        path = os.path.join(tmp, "invalid.md")
        with open(path, "wb") as f:
            f.write(source)

        chunker = MarkdownFileChunker()
        with patch.object(chunker.logger, "warning") as warning:
            node, chunks = await chunker.chunk("invalid.md")

        assert node.path == "invalid.md"
        assert "content before \ufffd content after" in "\n".join(chunk.text for chunk in chunks)
        with open(path, "rb") as f:
            assert f.read() == source
        warning.assert_called_once_with(
            "Invalid utf-8 in invalid.md at byte 23 (bytes: cd); "
            "indexed with replacement characters; source file unchanged",
        )


@pytest.mark.asyncio
async def test_invalid_utf8_strict_policy_still_raises():
    """Strict mode remains available when callers require exact decoding."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        with open(os.path.join(tmp, "invalid.md"), "wb") as f:
            f.write(b"valid\xcdinvalid")

        chunker = MarkdownFileChunker(invalid_encoding_policy="strict")
        try:
            await chunker.chunk("invalid.md")
        except UnicodeDecodeError as exc:
            assert exc.start == 5
        else:
            raise AssertionError("strict policy must reject invalid UTF-8")


def test_constructor_preserves_positional_arguments():
    """The decoding policy must not shift the established positional parameters."""
    chunker = MarkdownFileChunker("utf-8", 5000, False, 10, True, ["name"])

    assert chunker.encoding == "utf-8"
    assert chunker.chunk_byte_size == 5000
    assert chunker.embed_toc is False
    assert chunker.max_ast_sections == 10
    assert chunker.include_frontmatter_in_metadata is True
    assert chunker.include_frontmatter_keys_in_metadata == ["name"]


@pytest.mark.asyncio
async def test_plain_text_fallback_normalizes_newlines():
    """Markdown fallback chunks stay stable for equivalent platform newlines."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        path = os.path.join(tmp, "fallback.md")
        with open(path, "wb") as f:
            f.write(b"# One\r\nbody\r# Two\r\nbody\r\n")

        chunker = MarkdownFileChunker(max_ast_sections=0)
        _, original_chunks = await chunker.chunk("fallback.md")
        with open(path, "wb") as f:
            f.write(b"# One\nbody\n# Two\nbody\n")
        _, normalized_chunks = await chunker.chunk("fallback.md")

        assert [chunk.text for chunk in original_chunks] == [chunk.text for chunk in normalized_chunks]
        assert [chunk.id for chunk in original_chunks] == [chunk.id for chunk in normalized_chunks]


@pytest.mark.asyncio
async def test_invalid_ascii_is_replaced_for_markdown():
    """Markdown byte accounting accepts the configured codec's replacement text."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        source = b"# valid\ncontent before \xff content after\n"
        path = os.path.join(tmp, "invalid.md")
        with open(path, "wb") as f:
            f.write(source)

        chunker = MarkdownFileChunker(encoding="ascii")
        _, chunks = await chunker.chunk("invalid.md")

        assert "content before ? content after" in "\n".join(chunk.text for chunk in chunks)
        with open(path, "rb") as f:
            assert f.read() == source


@pytest.mark.asyncio
async def test_parse_frontmatter_only():
    """A file with only frontmatter (no body) → no chunks, no links."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        path = _write_md(tmp, "fm.md", "---\nname: t\n---\n")
        chunker = MarkdownFileChunker()
        node, chunks = await chunker.chunk(path)
        assert node.front_matter.name == "t"
        assert chunks == []
        assert node.links == []


@pytest.mark.parametrize("max_ast_sections", [0, None])
def test_markdown_source_lines_and_metadata_remain_separate(tmp_path, max_ast_sections):
    """Source coordinates cover body lines and frontmatter augments section metadata."""
    path = tmp_path / "note.md"
    source = b"---\nname: t\n---\n# H\nline 1\n[[target.md]]\n"
    path.write_bytes(source)
    chunker = MarkdownFileChunker(max_ast_sections=max_ast_sections, include_frontmatter_in_metadata=True)

    node, chunks = asyncio.run(chunker.chunk(path))

    assert len(chunks) == 1
    if max_ast_sections == 0:
        assert (chunks[0].start_line, chunks[0].end_line) == (4, 6)
        assert chunks[0].text == "# H\nline 1\n[[target.md]]\n"
        assert chunks[0].metadata == {"name": "t"}
    else:
        assert (chunks[0].start_line, chunks[0].end_line) == (5, 6)
        assert chunks[0].text == "H\n\nline 1\n[[target.md]]"
        assert chunks[0].metadata == {
            "name": "t",
            "section_idx": 0,
            "section_path": ["H"],
            "is_list_section": False,
            "is_oversized": False,
        }
    assert "name: t" not in chunks[0].text
    assert node.front_matter.name == "t"
    assert [link.target_path for link in node.links] == ["target.md"]
    assert node.chunk_ids == [chunks[0].id]
    assert path.read_bytes() == source


@pytest.mark.asyncio
async def test_parse_frontmatter_metadata_is_opt_in():
    """Section metadata is always present. Frontmatter metadata is opt-in."""

    section_metadata = {
        "section_idx": 0,
        "section_path": [],
        "is_list_section": False,
        "is_oversized": False,
    }

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = (
            "---\n"
            "name: locomo-event\n"
            "description: Jon lost his job\n"
            "conversation_date: 2023-01-19\n"
            "---\n"
            "Jon said he lost his job today.\n"
        )
        path = _write_md(tmp, "daily/2023-01-19/locomo-event.md", body)
        chunker = MarkdownFileChunker(chunk_char_size=250)
        _, chunks = await chunker.chunk(path)

        assert len(chunks) == 1
        assert chunks[0].metadata == section_metadata

        chunker = MarkdownFileChunker(chunk_char_size=250, include_frontmatter_in_metadata=True)
        _, chunks = await chunker.chunk(path)

        assert len(chunks) == 1
        assert chunks[0].metadata == {
            **section_metadata,
            "name": "locomo-event",
            "description": "Jon lost his job",
            "conversation_date": "2023-01-19",
        }


@pytest.mark.asyncio
async def test_parse_frontmatter_metadata_keys_allowlist():
    """``include_frontmatter_keys_in_metadata`` restricts copied keys to an allow-list."""

    section_metadata = {
        "section_idx": 0,
        "section_path": [],
        "is_list_section": False,
        "is_oversized": False,
    }

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = (
            "---\n"
            "name: locomo-event\n"
            "description: Jon lost his job\n"
            "conversation_date: 2023-01-19\n"
            "---\n"
            "Jon said he lost his job today.\n"
        )
        path = _write_md(tmp, "daily/2023-01-19/locomo-event.md", body)

        # Allow-list restricted to a single key.
        chunker = MarkdownFileChunker(
            chunk_char_size=250,
            include_frontmatter_in_metadata=True,
            include_frontmatter_keys_in_metadata=["conversation_date"],
        )
        _, chunks = await chunker.chunk(path)
        assert len(chunks) == 1
        assert chunks[0].metadata == {**section_metadata, "conversation_date": "2023-01-19"}

        # Allow-list with a key not present in frontmatter is a no-op for that key.
        chunker = MarkdownFileChunker(
            chunk_char_size=250,
            include_frontmatter_in_metadata=True,
            include_frontmatter_keys_in_metadata=["conversation_date", "absent"],
        )
        _, chunks = await chunker.chunk(path)
        assert chunks[0].metadata == {**section_metadata, "conversation_date": "2023-01-19"}

        # Empty allow-list (not None) keeps the legacy "all non-empty keys" behavior.
        chunker = MarkdownFileChunker(
            chunk_char_size=250,
            include_frontmatter_in_metadata=True,
            include_frontmatter_keys_in_metadata=[],
        )
        _, chunks = await chunker.chunk(path)
        assert chunks[0].metadata == {
            **section_metadata,
            "name": "locomo-event",
            "description": "Jon lost his job",
            "conversation_date": "2023-01-19",
        }

        # Allow-list is ignored when the master toggle is off (back-compat default).
        chunker = MarkdownFileChunker(
            chunk_char_size=250,
            include_frontmatter_in_metadata=False,
            include_frontmatter_keys_in_metadata=["conversation_date"],
        )
        _, chunks = await chunker.chunk(path)
        assert chunks[0].metadata == section_metadata


@pytest.mark.asyncio
async def test_parse_small_body_one_chunk():
    """A body shorter than chunk_byte_size produces exactly one chunk that contains the body."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = "# Hello\n\nthis is a small body."
        path = _write_md(tmp, "small.md", body)
        chunker = MarkdownFileChunker(chunk_byte_size=500)
        node, chunks = await chunker.chunk(path)
        assert len(chunks) == 1
        assert "this is a small body" in chunks[0].text
        assert node.chunk_ids == [chunks[0].id]


@pytest.mark.asyncio
async def test_parse_small_sections_keep_separate_body_chunks():
    """Small bodies stay paired with their own heading metadata."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        sections = "\n\n".join(f"# Section-{i}\n\n{'x' * 30}" for i in range(6))
        path = _write_md(tmp, "small-children.md", sections)
        chunker = MarkdownFileChunker(embed_toc=False)
        _, chunks = await chunker.chunk(path)

        assert [c.metadata["section_path"] for c in chunks] == [[f"Section-{i}"] for i in range(6)]
        assert [c.text for c in chunks] == ["x" * 30] * 6
        assert [(c.start_line, c.end_line) for c in chunks] == [(3 + 4 * i, 3 + 4 * i) for i in range(6)]

@pytest.mark.asyncio
async def test_parse_flushes_at_exact_character_limit():
    """An exactly full body chunk is finalized before subsequent content."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        path = _write_md(tmp, "exact-cache.md", f"# A\n\n{'x' * 100}\n\ny\n\n# B\n\nz")
        chunker = MarkdownFileChunker(chunk_char_size=100)
        _, chunks = await chunker.chunk(path)

        assert [c.text for c in chunks] == ["x" * 100, "A\n\ny", "B\n\nz"]
        assert len(chunks[0].text) == 100
        assert [c.metadata["section_path"] for c in chunks] == [["A"], ["A"], ["B"]]

@pytest.mark.asyncio
async def test_parse_nested_section_boundaries_are_preserved():
    """Each child heading gets a body chunk within its own section."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        leaves = "\n\n".join(f"## L{i}\n\n{'x' * 10}" for i in range(6))
        body = f"# A\n\na\n\n# Large\n\n{leaves}\n\n# C\n\nc"
        path = _write_md(tmp, "recursive-boundary.md", body)
        _, chunks = await MarkdownFileChunker(embed_toc=False).chunk(path)

        assert [c.text for c in chunks] == ["a", *(["x" * 10] * 6), "c"]
        assert [c.metadata["section_path"] for c in chunks] == [
            ["A"], *(["Large", f"L{i}"] for i in range(6)), ["C"],
        ]
        assert [c.start_line for c in chunks] == [3, 9, 13, 17, 21, 25, 29, 33]

@pytest.mark.asyncio
async def test_parse_oversized_body_splits():
    """Each complete paragraph is indexed once within the character budget."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        paras = [f"paragraph {i} with some content text here." for i in range(50)]
        path = _write_md(tmp, "big.md", "# H\n\n" + "\n\n".join(paras))
        chunker = MarkdownFileChunker()
        node, chunks = await chunker.chunk(path)

        assert [len(c.text) for c in chunks] == [250, 212, *([216] * 7), 173]
        content = [p for c in chunks for p in c.text.removeprefix("H\n\n").split("\n\n")]
        assert content == paras
        assert node.chunk_ids == [chunk.id for chunk in chunks]

@pytest.mark.asyncio
async def test_parse_links_literal_targets():
    """Wikilink targets are taken verbatim — full path → FileLink.target_path."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = "see [[topics/Alice.md]] and [[topics/Bob.md#sec]]"
        path = _write_md(tmp, "note.md", body)
        chunker = MarkdownFileChunker()
        node, _ = await chunker.chunk(path)
        pairs = {(link.target_path, link.target_anchor) for link in node.links}
        assert ("topics/Alice.md", None) in pairs
        assert ("topics/Bob.md", "sec") in pairs
        # source_path always equals the node's own path
        for link in node.links:
            assert link.source_path == node.path


@pytest.mark.asyncio
async def test_parse_links_short_and_no_ext_kept_literally():
    """Short and no-ext forms are NOT resolved — they're stored as-is.

    The parser does no resolution; whether the target exists is a
    ``lint:dangling`` concern. ``[[Alice]]`` becomes
    ``target_path='Alice'`` and will be flagged dangling unless a node
    with literal path 'Alice' actually exists.
    """

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = "see [[Alice]] and [[topics/Alice]] but also [[topics/Alice.md]]"
        path = _write_md(tmp, "note.md", body)
        chunker = MarkdownFileChunker()
        node, _ = await chunker.chunk(path)
        targets = {link.target_path for link in node.links}
        assert targets == {"Alice", "topics/Alice", "topics/Alice.md"}


@pytest.mark.asyncio
async def test_parse_links_legacy_relation_text_is_ignored():
    """Old relation wrappers do not prevent their inner wikilinks from parsing."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = "extends:: [[A.md]]\n\nsome [concerns:: [[B.md]]] inline\n"
        path = _write_md(tmp, "note.md", body)
        chunker = MarkdownFileChunker()
        node, _ = await chunker.chunk(path)
        assert {link.target_path for link in node.links} == {"A.md", "B.md"}


@pytest.mark.asyncio
async def test_parse_links_deduped():
    """Repeated wikilinks with the same target and anchor emit one FileLink."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = "[[A.md]] again [[A.md]] and [[A.md]]"
        path = _write_md(tmp, "note.md", body)
        chunker = MarkdownFileChunker()
        node, _ = await chunker.chunk(path)
        assert len([link for link in node.links if link.target_path == "A.md"]) == 1


def test_parse_min_chunk_byte_size_clamped():
    """chunk_byte_size below 100 should be clamped to 100."""
    chunker = MarkdownFileChunker(chunk_byte_size=10)
    assert chunker.chunk_byte_size == 100


@pytest.mark.asyncio
async def test_parse_embed_toc_prefixes_chunk_text():
    """When embed_toc=True, chunks emitted inside a section are prefixed by the heading."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = "# Top\n\n## Sub\n\nbody-content"
        path = _write_md(tmp, "toc.md", body)
        chunker = MarkdownFileChunker(chunk_byte_size=200, embed_toc=True)
        _, chunks = await chunker.chunk(path)
        # Single small section fits; check that the heading appears in text.
        assert any("Top" in c.text for c in chunks)


def test_parse_embed_toc_is_enabled_by_default():
    """The default adds bounded ancestor breadcrumbs without a full outline."""
    chunker = MarkdownFileChunker()
    assert chunker.embed_toc is True
    assert chunker.max_ast_sections == 100


def test_sections_ignore_fenced_headings_and_support_setext(tmp_path):
    """Headings inside a fenced block do not create section boundaries."""
    fence = "```markdown\n# Fake\nFake too\n---\n```"
    path = tmp_path / "fenced.md"
    path.write_text(f"# Real\n\n{fence}\n\nSetext\n===\n\nbody\n", encoding="utf-8")
    _, chunks = asyncio.run(MarkdownFileChunker(embed_toc=False).chunk(path))

    assert [c.metadata["section_path"] for c in chunks] == [["Real"], ["Setext"]]
    assert [c.text for c in chunks] == [fence, "body"]

@pytest.mark.asyncio
async def test_parse_excessive_sections_uses_plain_text_without_ast():
    """Inherited fallback is standalone, bounded, and bypasses mistletoe."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        sections = "\n\n".join(f"# Section-{i}\n\n{'x' * 480} [[target.md]]" for i in range(101))
        body = f"---\nname: fallback\n---\n{sections}"
        path = _write_md(tmp, "fallback.md", body)
        chunker = MarkdownFileChunker(
            chunk_byte_size=10000,
            embed_toc=True,
            max_ast_sections=100,
            include_frontmatter_in_metadata=True,
        )
        await chunker.start()
        try:
            with (
                patch(
                    "mistletoe.block_token.Document",
                    side_effect=AssertionError("fallback must not construct an AST"),
                ),
                patch.object(
                    chunker,
                    "chunk_content",
                    wraps=chunker.chunk_content,
                ) as chunk_content,
            ):
                node, chunks = await chunker.chunk(path)
            chunk_content.assert_called_once_with(sections, path, parse_links=True)
        finally:
            await chunker.close()

        assert isinstance(chunker, DefaultFileChunker)
        assert len(chunks) > 1
        assert max(len(chunk.text.encode("utf-8")) for chunk in chunks) <= chunker.chunk_byte_size
        assert chunks[0].start_line == 4
        assert node.front_matter.name == "fallback"
        assert node.chunk_ids == [chunk.id for chunk in chunks]
        assert {(link.target_path, link.source_path) for link in node.links} == {
            ("target.md", "fallback.md"),
        }
        assert all(chunk.metadata == {"name": "fallback"} for chunk in chunks)
        for i in (0, 100):
            assert any(f"# Section-{i}" in chunk.text for chunk in chunks)


@pytest.mark.asyncio
async def test_parse_sections_are_preserved_at_legacy_ast_limit():
    """Both sections keep distinct chunks at the configured AST threshold."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        path = _write_md(tmp, "at-limit.md", "# A\n\na\n\n# B\n\nb")
        chunker = MarkdownFileChunker(max_ast_sections=2)
        from mistletoe.block_token import Document

        with patch("mistletoe.block_token.Document", wraps=Document) as build_document:
            _, chunks = await chunker.chunk(path)

        build_document.assert_called_once()
        assert [c.text for c in chunks] == ["A\n\na", "B\n\nb"]
        assert [c.metadata["section_path"] for c in chunks] == [["A"], ["B"]]
        assert [(c.start_line, c.end_line) for c in chunks] == [(3, 3), (7, 7)]

@pytest.mark.asyncio
async def test_parse_small_sections_keep_headings_in_metadata():
    """Adjacent H2 sections keep their contents and heading paths separate."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        sections = "\n\n".join(f"## Section-{i:03d}\n\nfact-{i:03d}" for i in range(40))
        path = _write_md(tmp, "sections.md", f"# Root\n\n{sections}")
        _, chunks = await MarkdownFileChunker(embed_toc=False).chunk(path)

        assert [c.text for c in chunks] == [f"fact-{i:03d}" for i in range(40)]
        assert [c.metadata["section_path"] for c in chunks] == [["Root", f"Section-{i:03d}"] for i in range(40)]

@pytest.mark.asyncio
async def test_parse_embed_toc_uses_breadcrumbs_without_sibling_duplication():
    """Each chunk repeats its parent and only its own heading."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        sections = "\n\n".join(f"## Parallel-{i:03d}\n\nfact-{i:03d}" for i in range(40))
        path = _write_md(tmp, "breadcrumbs.md", f"# Root\n\n{sections}")
        _, chunks = await MarkdownFileChunker(embed_toc=True).chunk(path)

        assert [c.text for c in chunks] == [f"Root / Parallel-{i:03d}\n\nfact-{i:03d}" for i in range(40)]

@pytest.mark.asyncio
async def test_parse_heading_heavy_output_grows_linearly():
    """One thousand sections produce one breadcrumb and body per section."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        sections = "\n\n".join(f"## Observation-{i:04d}\n\nsynthetic fact" for i in range(1000))
        body = f"# Root\n\n{sections}"
        path = _write_md(tmp, "linear.md", body)
        _, chunks = await MarkdownFileChunker(embed_toc=True, max_ast_sections=None).chunk(path)

        assert [c.text for c in chunks] == [f"Root / Observation-{i:04d}\n\nsynthetic fact" for i in range(1000)]
        assert sum(len(c.text) for c in chunks) == 1000 * 39
        assert sum(len(c.text) for c in chunks) < 2 * len(body)

@pytest.mark.asyncio
async def test_parse_nested_sections_keep_own_breadcrumbs():
    """Nested chunks retain their own branch and leaf breadcrumb."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        branches = []
        for branch, fact in (("A", "a"), ("B", "b")):
            leaves = "\n\n".join(f"### {branch}{i}\n\n{fact * 45}" for i in range(4))
            branches.append(f"## {branch}\n\n{leaves}")
        branch_text = "\n\n".join(branches)
        path = _write_md(tmp, "nested.md", f"# Root\n\n{branch_text}")
        _, chunks = await MarkdownFileChunker(embed_toc=True).chunk(path)

        assert [c.text for c in chunks] == [
            f"Root / {branch} / {branch}{i}\n\n{fact * 45}"
            for branch, fact in (("A", "a"), ("B", "b"))
            for i in range(4)
        ]
        assert [len(c.text) for c in chunks] == [60] * 8

@pytest.mark.asyncio
async def test_parse_breadcrumbs_share_character_budget():
    """Multibyte text and its breadcrumb share the character budget."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        content_lines = [f"内容-{i}-" * 6 for i in range(4)]
        headings = ["根" * 15, "枝" * 15, "叶" * 15]
        header = " / ".join(headings)
        body = f"# {headings[0]}\n\n## {headings[1]}\n\n### {headings[2]}\n\n" + "\n".join(content_lines)
        path = _write_md(tmp, "breadcrumb-budget.md", body)
        _, chunks = await MarkdownFileChunker(chunk_char_size=112, embed_toc=True).chunk(path)

        assert [c.text for c in chunks] == [
            "\n".join(content_lines[:3]), header + "\n\n" + content_lines[3],
        ]
        assert [len(c.text) for c in chunks] == [92, 83]
        assert [c.metadata["section_path"] for c in chunks] == [headings, headings]

@pytest.mark.asyncio
async def test_parse_frontmatter_preserves_original_line_numbers():
    """Chunk line ranges are 1-based and refer to the original file, including frontmatter."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = "---\nname: t\n---\n# H\nline 1\nline 2\n"
        path = _write_md(tmp, "front-lines.md", body)
        chunker = MarkdownFileChunker(chunk_byte_size=500)
        _, chunks = await chunker.chunk(path)
        assert len(chunks) == 1
        assert chunks[0].start_line == 5
        assert chunks[0].end_line == 6
        assert chunks[0].text == "H\n\nline 1\nline 2"


@pytest.mark.asyncio
async def test_parse_frontmatter_offsets_atomic_table():
    """A complete table keeps the original source range after frontmatter."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        rows = "".join(f"| {i} | {i} |\n" for i in range(12))
        table = "| A | B |\n|---|---|\n" + rows
        path = _write_md(tmp, "front-table.md", "---\nname: t\n---\n" + table)
        _, chunks = await MarkdownFileChunker(chunk_char_size=100).chunk(path)
        assert [c.text for c in chunks] == [table.rstrip("\n")]
        assert [(c.start_line, c.end_line) for c in chunks] == [(4, 17)]
        assert chunks[0].metadata["is_list_section"] is True

@pytest.mark.asyncio
async def test_parse_bad_frontmatter_does_not_abort_chunking():
    """Invalid YAML frontmatter is ignored while the markdown body still chunks."""

    with tempfile.TemporaryDirectory() as tmp, temp_chdir(tmp):
        body = "---\nname: [\n---\n# H\nbody\n"
        path = _write_md(tmp, "bad-frontmatter.md", body)
        chunker = MarkdownFileChunker(chunk_byte_size=500)
        node, chunks = await chunker.chunk(path)
        assert node.front_matter.name == ""
        assert len(chunks) == 1
        assert (chunks[0].start_line, chunks[0].end_line) == (5, 5)
        assert chunks[0].text == "H\n\nbody"


@pytest.mark.asyncio
async def test_chunk_does_not_split_wikilink_at_boundary():
    """A wikilink straddling the chunk_byte_size boundary should be retreated to its start."""

    # Pre-link filler is 90 bytes, link itself is 19 bytes ("[[a-very-long-target]]"=22).
    # With chunk_byte_size=100, the boundary lands inside the link.
    prefix = "x" * 90
    link = "[[a-very-long-target]]"  # 22 bytes
    suffix = "y" * 90
    content = f"# H\n{prefix}{link}{suffix}"
    with tempfile.NamedTemporaryFile(mode="w", delete=False, suffix=".md") as f:
        f.write(content)
        temp_path = f.name

    try:
        chunker = MarkdownFileChunker(chunk_byte_size=100, overlap_byte_size=10, max_ast_sections=0)
        _, chunks = await chunker.chunk(temp_path)
        # The first chunk must NOT contain a partial link.
        first = chunks[0].text
        assert "[[" not in first or "]]" in first, f"first chunk has dangling '[[': {first!r}"
        # And the link should appear intact in some chunk.
        assert any(link in c.text for c in chunks), "link was split across all chunks"
    finally:
        os.unlink(temp_path)


@pytest.mark.asyncio
async def test_chunk_does_not_split_wikilink_in_overlap():
    """A wikilink landing inside the overlap region should be advanced past."""

    # 200-byte content, chunk=100, overlap=20. First chunk ends near byte 100,
    # next start = 80. Place a link straddling byte 80 to land in the overlap.
    prefix = "a" * 75
    link = "[[overlap-target]]"  # 18 bytes; spans bytes 75..93
    suffix = "b" * 110
    content = f"# H\n{prefix}{link}{suffix}"
    with tempfile.NamedTemporaryFile(mode="w", delete=False, suffix=".md") as f:
        f.write(content)
        temp_path = f.name

    try:
        chunker = MarkdownFileChunker(chunk_byte_size=100, overlap_byte_size=20, max_ast_sections=0)
        _, chunks = await chunker.chunk(temp_path)
        # No chunk should start mid-link.
        for c in chunks:
            t = c.text
            if "]]" in t and "[[" not in t.split("]]", 1)[0]:
                raise AssertionError(f"chunk starts mid-link: {t[:40]!r}")
        assert any(link in c.text for c in chunks)
    finally:
        os.unlink(temp_path)


@pytest.mark.asyncio
async def test_chunk_falls_back_for_oversize_link():
    """If a single link exceeds half the chunk size, the parser hard-cuts to make progress."""

    # chunk=100, link is 80 bytes, surrounded by short filler.
    # Retreating would leave a tiny chunk (< 50), so the fallback kicks in.
    prefix = "x" * 30
    link = "[[" + ("L" * 76) + "]]"  # 80 bytes total
    suffix = "y" * 200
    content = f"# H\n{prefix}{link}{suffix}"
    with tempfile.NamedTemporaryFile(mode="w", delete=False, suffix=".md") as f:
        f.write(content)
        temp_path = f.name

    try:
        chunker = MarkdownFileChunker(chunk_byte_size=100, overlap_byte_size=10, max_ast_sections=0)
        _, chunks = await chunker.chunk(temp_path)
        # Must terminate (not hang) and cover the whole file.
        assert len(chunks) >= 2
    finally:
        os.unlink(temp_path)
