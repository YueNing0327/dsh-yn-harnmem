"""BM25 inverted index with on-disk persistence.

On-disk truth source (see `_snapshot` / `_restore`):
    vocab               : dict[token, token_id]
    _doc_ids            : list[doc_id], indexed by doc_idx
    _doc_id_to_idx      : dict[doc_id, doc_idx]
    _doc_lens           : np.int32[n], indexed by doc_idx
    _deleted            : np.bool[n], lazy-delete flag per doc_idx
    _doc_token_ids      : list[np.int32[]], unique token_ids per doc
    _posting_doc_idxs   : dict[token_id, np.int32[]], posting list (doc_idx)
    _posting_tfs        : dict[token_id, np.int32[]], aligned term frequencies

Deletion is lazy: setting `_deleted[idx] = True` retires the slot. The posting
lists keep the stale entries until `optimize_index` rewrites them. Updating an
existing doc_id retires the old slot first, then allocates a fresh idx.
"""

import asyncio
import hashlib
import json
import math
import pickle
import re
from collections import Counter
from collections.abc import Collection, KeysView
from pathlib import Path
from uuid import uuid4

import numpy as np

from .base_keyword_index import BaseKeywordIndex
from ...core.registry import R
from ...utils.async_utils import complete_in_thread


_DELTA_LIMIT = 1024


@R.register("bm25")
class BM25Index(BaseKeywordIndex):
    """BM25 inverted index with lazy deletion and on-disk persistence."""

    def __init__(self, k1: float = 1.5, b: float = 0.75, index_version: str = "v1", **kwargs):
        super().__init__(**kwargs)
        self.k1 = k1
        self.b = b
        self.index_version = index_version

        self.vocab: dict[str, int] = {}
        self._doc_ids: list[str] = []
        self._doc_id_to_idx: dict[str, int] = {}
        self._doc_lens: np.ndarray = np.zeros(0, dtype=np.int32)
        self._total_len = 0
        self._deleted: np.ndarray = np.zeros(0, dtype=bool)
        self._doc_token_ids: list[np.ndarray] = []

        self._posting_doc_idxs: dict[int, np.ndarray] = {}
        self._posting_tfs: dict[int, np.ndarray] = {}

        self._delta_lens: list[int] = []
        self._delta_deleted: list[bool] = []
        self._delta_postings: dict[int, list[tuple[int, int]]] = {}
        self._df: dict[int, int] = {}
        self._tokens_by_id: list[str] = []
        self._live_counts: dict[str, Counter] = {}

        # IDF cache; invalidated whenever live-doc count or postings change.
        self._idf_cache: dict[int, float] = {}
        self._dump_lock = asyncio.Lock()
        self.transaction_owned = False

    # -- Properties -----------------------------------------------------------

    @property
    def index_file(self) -> Path:
        """Path of the persisted index, namespaced by component/tokenizer config."""
        if self.tokenizer is None:
            raise RuntimeError("Tokenizer not initialized. Call start() first.")
        name = type(self.tokenizer).__name__.replace("Tokenizer", "").lower()
        component_name = self._safe_filename_part(self.name)
        fingerprint = self._tokenizer_fingerprint()
        return self.component_metadata_path / f"bm25_{component_name}_{name}_{fingerprint}_{self.index_version}.pkl"

    @staticmethod
    def _safe_filename_part(value: str) -> str:
        """Make a short, stable filename segment from a component/config value."""
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", value).strip("._")
        return safe or "default"

    def _tokenizer_config(self) -> dict:
        """Return the tokenizer settings that affect token output."""
        if self.tokenizer is None:
            raise RuntimeError("Tokenizer not initialized. Call start() first.")

        config = {
            "class": type(self.tokenizer).__qualname__,
            "filter_stopwords": getattr(self.tokenizer, "filter_stopwords", None),
        }
        stopwords_path = getattr(self.tokenizer, "stopwords_path", None)
        if stopwords_path is not None:
            path = Path(stopwords_path)
            if path.exists() and path.is_file():
                config["stopwords_sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
            else:
                config["stopwords_sha256"] = None
        return config

    def _tokenizer_fingerprint(self) -> str:
        """Compact digest for tokenizer settings used in the index filename."""
        payload = json.dumps(self._tokenizer_config(), sort_keys=True, default=str)
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:12]

    @property
    def n_docs(self) -> int:
        """Number of live (non-deleted) documents."""
        return len(self._doc_id_to_idx)

    @property
    def total_len(self) -> int:
        """Sum of token counts across live documents."""
        return self._total_len

    @property
    def avg_len(self) -> float:
        """Average length of live documents, used for BM25 length normalization."""
        n = self.n_docs
        return self.total_len / n if n > 0 else 0.0

    @property
    def document_ids(self) -> KeysView[str]:
        """Return live document IDs without materializing per-document token metadata."""
        return self._doc_id_to_idx.keys()

    @property
    def doc_meta(self) -> dict[str, dict]:
        """Per-live-doc length and unique token_id set, keyed by doc_id."""
        return {
            self._doc_ids[idx]: {
                "len": self._length_at(idx),
                "token_ids": {int(t) for t in self._doc_token_ids[idx]},
            }
            for idx in range(len(self._doc_ids))
            if not self._is_deleted(idx)
        }

    @property
    def inverted_index(self) -> dict[int, dict[str, int]]:
        """Readable view of postings: token_id -> {doc_id: tf}, deleted skipped."""
        out: dict[int, dict[str, int]] = {}
        for tid in self._df:
            posting = {
                self._doc_ids[int(idx)]: int(tf)
                for doc_idxs, tfs in self._posting_layers(tid)
                for idx, tf in zip(doc_idxs, tfs)
                if not self._is_deleted(int(idx))
            }
            if posting:
                out[tid] = posting
        return out

    # -- Internal helpers -----------------------------------------------------

    def _tokens_to_ids(self, tokens: list[str]) -> list[int]:
        """Map tokens to ids, allocating a fresh id for any unseen token."""
        vocab = self.vocab
        ids: list[int] = []
        for token in tokens:
            token = token.strip()
            if not token:
                continue
            tid = vocab.get(token)
            if tid is None:
                tid = len(vocab)
                vocab[token] = tid
                self._tokens_by_id.append(token)
            ids.append(tid)
        return ids

    def _remove_doc(self, doc_id: str) -> None:
        """Lazy-delete a doc: flip `_deleted` and drop the id mapping."""
        idx = self._doc_id_to_idx.get(doc_id)
        if idx is None:
            return
        base_size = self._deleted.size
        if idx < base_size:
            self._deleted[idx] = True
        else:
            self._delta_deleted[idx - base_size] = True
        self._total_len -= self._length_at(idx)
        for tid in self._doc_token_ids[idx]:
            self._df[tid] -= 1
        self._live_counts.pop(doc_id)
        self._doc_id_to_idx.pop(doc_id, None)
        self._idf_cache = {}

    def _get_idf(self, token_id: int, n_docs: int | None = None) -> float:
        """Return the cached IDF for a token, computing it on miss."""
        if token_id in self._idf_cache:
            return self._idf_cache[token_id]
        df = self._df.get(token_id, 0)
        if n_docs is None:
            n_docs = self.n_docs
        idf = math.log(1 + (n_docs - df + 0.5) / (df + 0.5)) if df else 0.0
        self._idf_cache[token_id] = idf
        return idf

    def _prepare_doc(self, doc_id: str, tokens: list[str]) -> tuple[np.ndarray, int, Counter] | None:
        """Count prepared tokens; retire any prior version of `doc_id`."""
        self._remove_doc(doc_id)
        token_ids = self._tokens_to_ids(tokens)
        if not token_ids:
            return None
        counts = Counter(token_ids)
        unique_tids = np.fromiter(counts.keys(), dtype=np.int32, count=len(counts))
        return unique_tids, len(token_ids), counts

    def is_indexable(self, text: str) -> bool:
        """Return whether tokenization produces at least one BM25 term."""
        return bool(self._tokenize(text))

    def _append_doc_arrays(
        self,
        new_doc_ids: list[str],
        new_doc_lens: list[int],
        new_doc_token_ids: list[np.ndarray],
    ) -> None:
        """Append metadata for a batch of new docs to the doc-level arrays."""
        if not new_doc_ids:
            return
        self._doc_ids.extend(new_doc_ids)
        self._doc_token_ids.extend(new_doc_token_ids)
        self._delta_lens.extend(new_doc_lens)
        self._delta_deleted.extend([False] * len(new_doc_ids))
        self._total_len += sum(new_doc_lens)

    def _length_at(self, idx: int) -> int:
        size = self._doc_lens.size
        return int(self._doc_lens[idx]) if idx < size else self._delta_lens[idx - size]

    def _is_deleted(self, idx: int) -> bool:
        size = self._deleted.size
        return bool(self._deleted[idx]) if idx < size else self._delta_deleted[idx - size]

    def _posting_layers(self, tid: int):
        if tid in self._posting_doc_idxs:
            yield self._posting_doc_idxs[tid], self._posting_tfs[tid]
        if tid in self._delta_postings:
            pairs = np.asarray(self._delta_postings[tid], dtype=np.int32)
            yield pairs[:, 0], pairs[:, 1]

    def _extend_postings(self, pending: dict[int, list[tuple[int, int]]]) -> None:
        for tid, items in pending.items():
            self._delta_postings.setdefault(tid, []).extend(items)
            self._df[tid] = self._df.get(tid, 0) + len(items)
        if len(self._delta_lens) >= _DELTA_LIMIT:
            self._merge_delta()

    def _merge_delta(self) -> None:
        if not self._delta_lens:
            return
        self._doc_lens = np.concatenate((self._doc_lens, np.asarray(self._delta_lens, dtype=np.int32)))
        self._deleted = np.concatenate((self._deleted, np.asarray(self._delta_deleted, dtype=bool)))
        for tid, entries in self._delta_postings.items():
            pairs = np.asarray(entries, dtype=np.int32)
            indices, counts = pairs[:, 0], pairs[:, 1]
            if tid in self._posting_doc_idxs:
                indices = np.concatenate((self._posting_doc_idxs[tid], indices))
                counts = np.concatenate((self._posting_tfs[tid], counts))
            self._posting_doc_idxs[tid] = indices
            self._posting_tfs[tid] = counts
        self._delta_lens.clear()
        self._delta_deleted.clear()
        self._delta_postings.clear()

    @property
    def slot_count(self) -> int:
        return len(self._doc_ids)

    def shard_rows(self, chunk_ids: list[str]) -> list:
        """Encode live slots and term counts, independent of vocabulary numbering."""
        return [
            (self._doc_id_to_idx[cid], cid, [(self._tokens_by_id[tid], tf) for tid, tf in self._live_counts[cid].items()])
            for cid in chunk_ids
            if cid in self._doc_id_to_idx
        ]

    def restore_shards(self, slot_count: int, rows) -> None:
        """Restore live postings while retaining retired slots for identical tie ordering."""
        self._reset_memory()
        self._doc_ids = [""] * slot_count
        self._doc_lens = np.zeros(slot_count, dtype=np.int32)
        self._deleted = np.ones(slot_count, dtype=bool)
        self._doc_token_ids = [np.empty(0, dtype=np.int32)] * slot_count
        postings: dict[int, list[tuple[int, int]]] = {}
        for idx, cid, terms in rows:
            if not 0 <= idx < slot_count or not self._deleted[idx] or cid in self._doc_id_to_idx or not terms:
                raise ValueError("Invalid BM25 shard slot")
            counts = dict(zip(self._tokens_to_ids([token for token, _ in terms]), [tf for _, tf in terms]))
            if len(counts) != len(terms) or any(tf <= 0 for tf in counts.values()):
                raise ValueError("Invalid BM25 shard term counts")
            length = sum(counts.values())
            self._doc_ids[idx] = cid
            self._doc_id_to_idx[cid] = idx
            self._doc_lens[idx] = length
            self._deleted[idx] = False
            self._doc_token_ids[idx] = np.fromiter(counts, dtype=np.int32)
            self._live_counts[cid] = Counter(counts)
            self._total_len += length
            for tid, tf in counts.items():
                postings.setdefault(tid, []).append((idx, tf))
        for tid, entries in postings.items():
            pairs = np.asarray(entries, dtype=np.int32)
            self._posting_doc_idxs[tid] = pairs[:, 0].copy()
            self._posting_tfs[tid] = pairs[:, 1].copy()
            self._df[tid] = len(entries)

    def _encode_query(self, query: str) -> list[int]:
        """Tokenize query; drop OOV terms; deduplicate while preserving order."""
        vocab = self.vocab
        return list(dict.fromkeys(vocab[t] for t in self._tokenize(query) if t in vocab))

    def _top_k(self, scores: np.ndarray, limit: int) -> np.ndarray:
        """Indices of the top `limit` strictly-positive scores, descending."""
        if limit <= 0:
            return np.empty(0, dtype=np.int64)
        positive_count = int((scores > 0).sum())
        if positive_count == 0:
            return np.empty(0, dtype=np.int64)
        k = min(limit, positive_count)
        if k >= scores.size:
            return np.argsort(-scores)[:k]
        top = np.argpartition(-scores, k - 1)[:k]
        return top[np.argsort(-scores[top])]

    # -- Public API -----------------------------------------------------------

    async def add_docs(self, docs_dict: dict[str, str]) -> None:
        """Add or replace documents in batch (existing doc_ids are overwritten)."""
        if not docs_dict:
            return

        # Tokenization can fail; finish it before retiring documents or allocating slots.
        tokenized_docs = {doc_id: self._tokenize(content) for doc_id, content in docs_dict.items()}

        if not self.slot_count and len(docs_dict) >= _DELTA_LIMIT:
            self._build_empty_batch(tokenized_docs)
            return

        new_doc_ids: list[str] = []
        new_doc_lens: list[int] = []
        new_doc_token_ids: list[np.ndarray] = []
        pending: dict[int, list[tuple[int, int]]] = {}
        next_idx = len(self._doc_ids)

        for doc_id, tokens in tokenized_docs.items():
            prepared = self._prepare_doc(doc_id, tokens)
            if prepared is None:
                continue
            unique_tids, n_tokens, token_counts = prepared

            idx = next_idx
            next_idx += 1
            new_doc_ids.append(doc_id)
            new_doc_lens.append(n_tokens)
            new_doc_token_ids.append(unique_tids)
            self._doc_id_to_idx[doc_id] = idx
            self._live_counts[doc_id] = token_counts
            for tid, tf in token_counts.items():
                pending.setdefault(tid, []).append((idx, tf))

        self._append_doc_arrays(new_doc_ids, new_doc_lens, new_doc_token_ids)
        self._extend_postings(pending)
        self._idf_cache = {}

    def _build_empty_batch(self, tokenized_docs: dict[str, list[str]]) -> None:
        """Transpose document-major counts into stable posting lists once at cold build."""
        vocab = self.vocab
        lengths = []
        counts_flat = []
        for cid, tokens in tokenized_docs.items():
            counts = Counter(filter(None, map(str.strip, tokens)))
            if not counts:
                continue
            # Allocate in first-seen order, matching the incremental path.
            for term in counts:
                if term not in vocab:
                    vocab[term] = len(vocab)
                    self._tokens_by_id.append(term)
            ids = list(map(vocab.__getitem__, counts))
            self._live_counts[cid] = dict(zip(ids, counts.values()))
            self._doc_token_ids.append(np.asarray(ids, dtype=np.int32))
            counts_flat.append(np.fromiter(counts.values(), dtype=np.int32, count=len(ids)))
            self._doc_id_to_idx[cid] = len(lengths)
            self._doc_ids.append(cid)
            lengths.append(counts.total())
        if not lengths:
            return
        self._doc_lens = np.asarray(lengths, dtype=np.int32)
        self._deleted = np.zeros(len(lengths), dtype=bool)
        self._total_len = sum(lengths)
        tids = np.concatenate(self._doc_token_ids)
        order = np.argsort(tids, kind="stable")
        docs = np.repeat(np.arange(len(lengths), dtype=np.int32), [len(x) for x in self._doc_token_ids])[order]
        frequencies = np.concatenate(counts_flat)[order]
        offset = 0
        for tid, size in enumerate(np.bincount(tids).tolist()):
            if size:
                self._posting_doc_idxs[tid] = docs[offset:offset + size]
                self._posting_tfs[tid] = frequencies[offset:offset + size]
                self._df[tid] = size
                offset += size
        self._idf_cache.clear()

    async def delete_docs(self, doc_ids: list[str]) -> None:
        """Lazy-delete a batch of doc_ids; physical reclaim happens in optimize_index."""
        for doc_id in doc_ids:
            self._remove_doc(doc_id)
        self._idf_cache = {}

    def _score_query(self, query_ids: list[int], candidate_idxs: np.ndarray | None = None) -> np.ndarray:
        """Compute BM25 scores globally or for selected live document indexes."""
        n_docs = self.n_docs
        if n_docs == 0:
            size = len(self._doc_ids) if candidate_idxs is None else candidate_idxs.size
            return np.zeros(size, dtype=np.float32)

        avg_len = self.total_len / n_docs
        k1, b = self.k1, self.b
        denom_base = k1 * (1.0 - b)
        denom_norm = k1 * b / avg_len if avg_len > 0 else 0.0

        size = len(self._doc_ids) if candidate_idxs is None else candidate_idxs.size
        scores = np.zeros(size, dtype=np.float32)
        doc_lengths = self._doc_lens
        if self._delta_lens:
            doc_lengths = np.concatenate((doc_lengths, np.asarray(self._delta_lens, dtype=np.int32)))
        for tid in query_ids:
            idf = self._get_idf(tid, n_docs)
            if idf == 0.0:
                continue

            for posting_idxs, posting_tfs in self._posting_layers(tid):
                if candidate_idxs is None:
                    posting_positions = slice(None)
                    score_positions = posting_idxs
                else:
                    _common, posting_positions, score_positions = np.intersect1d(
                        posting_idxs,
                        candidate_idxs,
                        assume_unique=True,
                        return_indices=True,
                    )
                    if score_positions.size == 0:
                        continue

                doc_idxs = posting_idxs[posting_positions]
                tfs = posting_tfs[posting_positions].astype(np.float32)
                doc_lens = doc_lengths[doc_idxs].astype(np.float32)
                # Each doc_idx appears at most once per posting list (Counter dedups
                # within a doc, and updates allocate fresh idxs), so fancy-index
                # accumulation is safe here.
                scores[score_positions] += idf * tfs * (k1 + 1.0) / (tfs + denom_base + denom_norm * doc_lens)

        if candidate_idxs is None:
            base_size = self._deleted.size
            base_scores = scores[:base_size]
            base_scores[self._deleted] = 0.0
            if self._delta_deleted:
                delta_scores = scores[base_size:]
                delta_scores[np.asarray(self._delta_deleted, dtype=bool)] = 0.0
        return scores

    def _score_query_documents(
        self,
        query_ids: list[int],
        document_ids: Collection[str],
    ) -> tuple[np.ndarray, np.ndarray]:
        """Score live selected documents while retaining global BM25 statistics."""
        candidate_idxs = np.array(
            sorted({self._doc_id_to_idx[doc_id] for doc_id in document_ids if doc_id in self._doc_id_to_idx}),
            dtype=np.int32,
        )
        return candidate_idxs, self._score_query(query_ids, candidate_idxs)

    async def retrieve(self, query: str, limit: int = 3) -> dict[str, float]:
        """BM25 retrieval; returns {doc_id: score} sorted by score descending."""
        n_docs = self.n_docs
        if n_docs == 0:
            return {}
        query_ids = self._encode_query(query)
        if not query_ids:
            return {}

        scores = self._score_query(query_ids)
        top_idxs = self._top_k(scores, limit)
        return {self._doc_ids[int(i)]: float(scores[int(i)]) for i in top_idxs}

    async def score_documents(self, query: str, document_ids: Collection[str]) -> dict[str, float]:
        """Return every positive-scoring selected document in descending order."""
        query_ids = self._encode_query(query)
        if not query_ids:
            return {}
        candidate_idxs, scores = self._score_query_documents(query_ids, document_ids)
        ranked = self._top_k(scores, scores.size)
        return {self._doc_ids[int(candidate_idxs[i])]: float(scores[i]) for i in ranked}

    async def retrieve_filtered(
        self,
        query: str,
        limit: int,
        document_ids: Collection[str],
    ) -> dict[str, float]:
        """Return exact BM25 top-k within selected documents."""
        if limit <= 0:
            return {}
        query_ids = self._encode_query(query)
        if not query_ids:
            return {}
        candidate_idxs, scores = self._score_query_documents(query_ids, document_ids)
        ranked = self._top_k(scores, limit)
        return {self._doc_ids[int(candidate_idxs[i])]: float(scores[i]) for i in ranked}

    # -- Persistence ----------------------------------------------------------

    def _snapshot(self) -> dict:
        """Bundle every persistent field; mirrors `_restore`."""
        self._merge_delta()
        return {
            "tokenizer_config": self._tokenizer_config(),
            "tokenizer_fingerprint": self._tokenizer_fingerprint(),
            "vocab": dict(self.vocab),
            "doc_ids": list(self._doc_ids),
            "doc_id_to_idx": dict(self._doc_id_to_idx),
            "doc_lens": self._doc_lens.copy(),
            "deleted": self._deleted.copy(),
            "doc_token_ids": [token_ids.copy() for token_ids in self._doc_token_ids],
            "posting_doc_idxs": {token_id: doc_idxs.copy() for token_id, doc_idxs in self._posting_doc_idxs.items()},
            "posting_tfs": {
                token_id: term_frequencies.copy() for token_id, term_frequencies in self._posting_tfs.items()
            },
            "k1": self.k1,
            "b": self.b,
        }

    def _restore(self, data: dict) -> None:
        """Restore index state from a `_snapshot` dict."""
        expected = self._tokenizer_fingerprint()
        actual = data.get("tokenizer_fingerprint")
        if actual is not None and actual != expected:
            raise ValueError(f"Tokenizer fingerprint mismatch: expected {expected}, got {actual}")
        self._reset_memory()
        self.vocab = data["vocab"]
        self._doc_ids = data["doc_ids"]
        self._doc_id_to_idx = data["doc_id_to_idx"]
        self._doc_lens = data["doc_lens"]
        self._deleted = data["deleted"]
        # Derived state: old snapshots remain valid without a format change.
        self._total_len = int(self._doc_lens[~self._deleted].sum())
        self._doc_token_ids = data["doc_token_ids"]
        self._posting_doc_idxs = data["posting_doc_idxs"]
        self._posting_tfs = data["posting_tfs"]
        self.k1 = data.get("k1", 1.5)
        self.b = data.get("b", 0.75)
        self._restore_derived_fields()

    async def dump(self) -> None:
        """Persist the index via temp file + atomic rename to avoid torn writes."""
        if self.transaction_owned:
            return
        async with self._dump_lock:
            if self.n_docs == 0 and not self.vocab:
                self.index_file.unlink(missing_ok=True)
                return
            try:
                # Keep snapshotting synchronous so the worker receives one coherent
                # index generation. Move it off-loop only if profiling identifies this
                # copy, rather than pickle/file I/O, as a material event-loop stall.
                snapshot = self._snapshot()
                await complete_in_thread(self._dump_sync, snapshot)
                self.logger.info(f"Saved {self.n_docs} docs to {self.index_file}")
            except Exception as e:
                self.logger.exception(f"Failed to write {self.index_file}: {e}")
                raise

    def _dump_sync(self, snapshot: dict) -> None:
        self.index_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.index_file.with_name(f".{self.index_file.name}.{uuid4().hex}.tmp")
        try:
            with open(tmp, "wb") as file:
                pickle.dump(snapshot, file)
            tmp.replace(self.index_file)
        finally:
            tmp.unlink(missing_ok=True)

    async def load(self) -> None:
        """Load from disk; missing file is a no-op, corrupt file resets state."""
        if not self.index_file.exists():
            return
        try:
            data = await asyncio.to_thread(self._load_sync)
            self._restore(data)
            self.logger.info(f"Loaded {self.n_docs} docs from {self.index_file}")
        except Exception as e:
            self.logger.exception(f"Failed to load index: {e}")
            self.index_file.unlink(missing_ok=True)
            await self.clear()

    def _load_sync(self) -> dict:
        with open(self.index_file, "rb") as file:
            return pickle.load(file)

    def _restore_derived_fields(self) -> None:
        self._tokens_by_id = sorted(self.vocab, key=self.vocab.__getitem__)
        self._live_counts = {cid: Counter() for cid in self._doc_id_to_idx}
        self._df = {}
        for tid, indices in self._posting_doc_idxs.items():
            self._df[tid] = int((~self._deleted[indices]).sum())
            for idx, tf in zip(indices, self._posting_tfs[tid]):
                if not self._deleted[idx]:
                    self._live_counts[self._doc_ids[idx]][tid] = int(tf)
        self._idf_cache = {}

    def _reset_memory(self) -> None:
        self.vocab = {}
        self._doc_ids = []
        self._doc_id_to_idx = {}
        self._doc_lens = np.zeros(0, dtype=np.int32)
        self._total_len = 0
        self._deleted = np.zeros(0, dtype=bool)
        self._doc_token_ids = []
        self._posting_doc_idxs = {}
        self._posting_tfs = {}
        self._delta_lens.clear()
        self._delta_deleted.clear()
        self._delta_postings.clear()
        self._df.clear()
        self._tokens_by_id.clear()
        self._live_counts.clear()
        self._idf_cache.clear()

    async def clear(self) -> None:
        """Reset in-memory state and remove the standalone snapshot."""
        async with self._dump_lock:
            self._reset_memory()
            if not self.transaction_owned:
                self.index_file.unlink(missing_ok=True)

    # -- Compaction -----------------------------------------------------------

    def _build_idx_remap(self, active_mask: np.ndarray) -> tuple[np.ndarray, int]:
        """Build an old_idx -> new_idx array (-1 for retired slots)."""
        active_old_idxs = np.where(active_mask)[0]
        n_active = int(active_old_idxs.size)
        remap = -np.ones(self._deleted.size, dtype=np.int32)
        remap[active_old_idxs] = np.arange(n_active, dtype=np.int32)
        return remap, n_active

    def _compact_vocab(self, active_mask: np.ndarray) -> tuple[dict[str, int], dict[int, int]]:
        """Keep only tokens still referenced by a live doc; renumber contiguously."""
        used_tids = {tid for tid, doc_idxs in self._posting_doc_idxs.items() if active_mask[doc_idxs].any()}
        new_vocab: dict[str, int] = {}
        old_to_new: dict[int, int] = {}
        for token, old_tid in self.vocab.items():
            if old_tid in used_tids:
                new_tid = len(new_vocab)
                new_vocab[token] = new_tid
                old_to_new[old_tid] = new_tid
        return new_vocab, old_to_new

    def _compact_postings(
        self,
        active_mask: np.ndarray,
        old_to_new_idx: np.ndarray,
        old_tid_to_new: dict[int, int],
    ) -> tuple[dict[int, np.ndarray], dict[int, np.ndarray]]:
        """Drop deleted entries and rewrite postings under new idx/tid numbering."""
        new_idxs: dict[int, np.ndarray] = {}
        new_tfs: dict[int, np.ndarray] = {}
        for tid, doc_idxs in self._posting_doc_idxs.items():
            if tid not in old_tid_to_new:
                continue
            mask = active_mask[doc_idxs]
            new_tid = old_tid_to_new[tid]
            new_idxs[new_tid] = old_to_new_idx[doc_idxs[mask]].astype(np.int32, copy=False)
            new_tfs[new_tid] = self._posting_tfs[tid][mask].astype(np.int32, copy=False)
        return new_idxs, new_tfs

    def _compact_docs(
        self,
        active_mask: np.ndarray,
        old_tid_to_new: dict[int, int],
    ) -> tuple[list[str], list[np.ndarray]]:
        """Rebuild doc_id list and unique-token arrays under the new vocab."""
        active_old_idxs = np.where(active_mask)[0]
        new_doc_ids = [self._doc_ids[int(i)] for i in active_old_idxs]
        new_doc_token_ids = [
            np.fromiter(
                (old_tid_to_new[int(t)] for t in self._doc_token_ids[int(i)] if int(t) in old_tid_to_new),
                dtype=np.int32,
            )
            for i in active_old_idxs
        ]
        return new_doc_ids, new_doc_token_ids

    async def optimize_index(self) -> None:
        """Physically reclaim deleted docs and unused vocab entries."""
        self._merge_delta()
        if self._deleted.size == 0:
            return
        active_mask = ~self._deleted
        if not active_mask.any():
            await self.clear()
            return

        old_to_new_idx, n_active = self._build_idx_remap(active_mask)
        new_vocab, old_tid_to_new = self._compact_vocab(active_mask)
        new_posting_idxs, new_posting_tfs = self._compact_postings(
            active_mask,
            old_to_new_idx,
            old_tid_to_new,
        )
        new_doc_ids, new_doc_token_ids = self._compact_docs(active_mask, old_tid_to_new)

        self.vocab = new_vocab
        self._doc_ids = new_doc_ids
        self._doc_id_to_idx = {doc_id: i for i, doc_id in enumerate(new_doc_ids)}
        self._doc_lens = self._doc_lens[active_mask].astype(np.int32, copy=True)
        self._total_len = int(self._doc_lens.sum())
        self._deleted = np.zeros(n_active, dtype=bool)
        self._doc_token_ids = new_doc_token_ids
        self._posting_doc_idxs = new_posting_idxs
        self._posting_tfs = new_posting_tfs
        self._restore_derived_fields()
