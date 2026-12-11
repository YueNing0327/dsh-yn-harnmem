"""Contract for the experimental, dependency-free Chinese BM25 tokenizer."""

from types import SimpleNamespace

import pytest

from reme.components.file_store.local_file_store import LocalFileStore
from reme.components.keyword_index import BM25Index
from reme.components.tokenizer import RegexTokenizer

from reme.components.tokenizer import CjkBigramTokenizer


@pytest.mark.asyncio
async def test_stopwords_only_affect_single_han_characters(tmp_path):
    path = tmp_path / "stopwords"
    path.write_text("我\n的\n的书\n说的\na\n1\n", encoding="utf-8")
    tokenizer = CjkBigramTokenizer(stopwords_path=path)
    await tokenizer.start()
    try:
        mine, said, latin = tokenizer.tokenize(["我的书", "他说的", "A 1"])
        assert mine == ["书", "的书"]
        assert "说的" in said and "的" not in said
        assert latin == ["a", "1"]
    finally:
        await tokenizer.close()


@pytest.mark.parametrize("text,pair", [("的那", "的那"), ("来的", "来的"), ("在我", "在我")])
def test_pure_function_pairs_are_dropped(text, pair):
    assert pair not in CjkBigramTokenizer(filter_stopwords=False).tokenize([text])[0]


@pytest.mark.parametrize("boundary", ["，", " ", "A", "9", "_", "　"])
def test_pairs_do_not_cross_runs(boundary):
    assert "好的" not in CjkBigramTokenizer().tokenize([f"好{boundary}的"])[0]


def test_ascii_numbers_dates_and_repeated_terms():
    tokenizer = CjkBigramTokenizer(filter_stopwords=False)
    assert tokenizer.tokenize(["T_T A7 2026-12-10"])[0] == ["t_t", "a", "7", "2026", "12", "10"]
    assert tokenizer.tokenize(["T_T"], lower=False) == [["T_T"]]
    assert tokenizer.tokenize(["书书书"])[0].count("书书") == 2


@pytest.mark.asyncio
async def test_new_index_rebuilds_from_same_chunks_without_replacing_old_pickle(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    chunks = {"existing-id": SimpleNamespace(text="红茶口味")}
    original = BM25Index()
    original.tokenizer = RegexTokenizer()
    await original.add_docs({cid: chunk.text for cid, chunk in chunks.items()})
    await original.dump()
    snapshot = original.index_file.read_bytes()

    index = BM25Index()
    index.tokenizer = CjkBigramTokenizer()
    assert index.index_file != original.index_file
    await index.load()
    assert not index.document_ids
    store = LocalFileStore(name="tokenizer-rebuild", embedding_store="")
    store.file_chunks = chunks
    store.keyword_index = index
    await store._sync_keyword_index_from_chunks()
    assert set(index.document_ids) == set(chunks)
    assert "红茶" in index.vocab and "红茶" not in original.vocab
    assert index.index_file.is_file()
    assert original.index_file.read_bytes() == snapshot
