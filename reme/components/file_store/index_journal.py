"""Publish coherent local index generations backed by one SQLite transaction."""

import hashlib
import os
import sqlite3
from contextlib import contextmanager
from itertools import chain
from pathlib import Path
from uuid import uuid4


class IndexJournal:
    """Keep immutable objects in a pack and their path references in SQLite.

    SQLite is the recovery authority. The pointer is published only after the
    transaction is durable. Opening a journal rolls a missing or stale pointer
    forward before any references can be read. A writer must start from the
    generation it loaded, so a stale process cannot overwrite newer references.
    """

    def __init__(self, root: Path):
        root.mkdir(parents=True, exist_ok=True)
        self.pointer = root / "CURRENT"
        self.pack = root / "objects.pack"
        database = root / "index.sqlite3"
        if self.pointer.exists() and not database.is_file():
            raise ValueError("Published index journal is missing")
        self._object_offsets = None
        self.connection = sqlite3.connect(database)
        try:
            self.connection.execute("PRAGMA page_size = 512")
            self.connection.execute("PRAGMA journal_mode = WAL")
            self.connection.execute("PRAGMA wal_autocheckpoint = 32768")
            self.connection.execute("PRAGMA synchronous = FULL")
            self.connection.execute("PRAGMA foreign_keys = ON")
            self.connection.executescript("""
                CREATE TABLE IF NOT EXISTS state (
                    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                    generation INTEGER NOT NULL,
                    slots INTEGER NOT NULL,
                    keyword_config TEXT NOT NULL,
                    pack_end INTEGER NOT NULL
                );
                INSERT OR IGNORE INTO state VALUES (1, 0, 0, '', 0);
                CREATE TABLE IF NOT EXISTS objects (
                    pack_offset INTEGER PRIMARY KEY,
                    byte_count INTEGER NOT NULL,
                    digest BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS files (
                    path TEXT PRIMARY KEY,
                    chunks INTEGER NOT NULL REFERENCES objects(pack_offset),
                    graph INTEGER NOT NULL REFERENCES objects(pack_offset),
                    keyword INTEGER NOT NULL REFERENCES objects(pack_offset)
                ) WITHOUT ROWID;
            """)
        except BaseException:
            self.connection.close()
            raise

    @contextmanager
    def _transaction(self):
        self.connection.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.connection.commit()
        except BaseException:
            self.connection.rollback()
            raise

    def _state(self):
        return self.connection.execute(
            "SELECT generation, slots, keyword_config, pack_end FROM state WHERE singleton = 1",
        ).fetchone()

    def _publish(self, generation: int) -> None:
        try:
            published = int(self.pointer.read_bytes())
        except FileNotFoundError:
            published = 0
        except ValueError:
            if generation == 0:
                raise ValueError("Index pointer exists without a committed generation") from None
            published = -1
        if published > generation:
            raise ValueError("Index pointer is ahead of its journal")
        if generation == published:
            return
        temporary = self.pointer.with_name(f".current-{uuid4().hex}.tmp")
        try:
            with temporary.open("xb") as handle:
                handle.write(f"{generation}\n".encode("ascii"))
            self._boundary("pointer_prepared")
            os.replace(temporary, self.pointer)
            self._boundary("pointer_replaced")
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise

    @contextmanager
    def read(self):
        """Read one generation under the same lock used to publish it."""
        with self._transaction():
            generation, slots, config, _ = self._state()
            # A recovery read may observe commits from another process.
            self._object_offsets = None
            self._publish(generation)
            objects = self.connection.execute("""
                SELECT files.path, chunks.digest, chunks.pack_offset, chunks.byte_count,
                       graph.digest, graph.pack_offset, graph.byte_count,
                       keyword.digest, keyword.pack_offset, keyword.byte_count
                FROM files
                LEFT JOIN objects AS chunks ON chunks.pack_offset = files.chunks
                LEFT JOIN objects AS graph ON graph.pack_offset = files.graph
                LEFT JOIN objects AS keyword ON keyword.pack_offset = files.keyword
                ORDER BY files.path
            """)
            yield generation, slots, config, self._verified_rows(objects)

    def _verified_rows(self, rows):
        first = rows.fetchone()
        if first is None:
            return
        with self.pack.open("rb") as pack:
            for path, *fields in chain((first,), rows):
                parts = []
                for index in range(0, len(fields), 3):
                    digest, offset, size = fields[index : index + 3]
                    if offset is None or size is None or offset < 0 or size < 0:
                        raise ValueError(f"Invalid object reference for {path!r}")
                    pack.seek(offset)
                    payload = pack.read(size)
                    if len(payload) != size or hashlib.sha256(payload).digest() != digest:
                        raise ValueError(f"Index shard digest mismatch for {path!r}")
                    parts.append(payload)
                yield path, *parts

    def commit(self, expected_generation: int, slots: int, config: str, changes) -> int:
        with self._transaction(), self.pack.open("ab") as pack:
            state = self._state()
            generation = state[0]
            if generation != expected_generation:
                raise RuntimeError("Index generation changed in another writer; reopen the store")
            if self._object_offsets is None:
                self._object_offsets = dict(self.connection.execute("SELECT digest, pack_offset FROM objects"))
            pending_offsets = {}
            changed = generation == 0 or state[1:3] != (slots, config)
            initial_offset = pack.seek(0, os.SEEK_END)
            if initial_offset < state[3]:
                raise ValueError("Index object pack is shorter than its committed length")
            offset = initial_offset
            for path, parts in changes:
                if parts is None:
                    cursor = self.connection.execute("DELETE FROM files WHERE path = ?", (path,))
                    changed |= cursor.rowcount > 0
                    continue
                previous = self.connection.execute(
                    "SELECT chunks, graph, keyword FROM files WHERE path = ?", (path,),
                ).fetchone()
                refs = []
                additions = []
                for payload in parts:
                    digest = hashlib.sha256(payload).digest()
                    ref = self._object_offsets.get(digest)
                    if ref is None:
                        ref = pending_offsets.get(digest)
                    if ref is None:
                        ref = offset
                        self.connection.execute("INSERT INTO objects VALUES (?, ?, ?)", (ref, len(payload), digest))
                        pending_offsets[digest] = ref
                        additions.append(payload)
                        offset += len(payload)
                    refs.append(ref)
                if additions:
                    pack.write(b"".join(additions))
                if tuple(refs) == previous:
                    continue
                self._boundary("objects_staged")
                self.connection.execute("""
                    INSERT INTO files VALUES (?, ?, ?, ?)
                    ON CONFLICT(path) DO UPDATE SET
                        chunks = excluded.chunks, graph = excluded.graph, keyword = excluded.keyword
                """, (path, *refs))
                changed = True
            if offset != initial_offset:
                # References must never survive without the bytes they name.
                # An interrupted transaction can leave unused bytes at the end.
                pack.flush()
                os.fsync(pack.fileno())
                self._boundary("pack_synced")
            if changed:
                generation += 1
                self.connection.execute(
                    "UPDATE state SET generation = ?, slots = ?, keyword_config = ?, pack_end = ?",
                    (generation, slots, config, offset if offset != initial_offset else state[3]),
                )
                self._boundary("commit_pending")
        self._object_offsets.update(pending_offsets)
        if not changed:
            return generation
        self._boundary("transaction_committed")
        # This lock also prevents an older writer from publishing over a newer one.
        with self._transaction():
            current_generation = self._state()[0]
            self._publish(current_generation)
            if current_generation != generation:
                raise RuntimeError("Index advanced in another writer; reopen the store")
        return generation

    @staticmethod
    def _boundary(_phase: str) -> None:
        """I/O boundary exposed to the subprocess crash test."""

    def close(self) -> None:
        self.connection.close()

