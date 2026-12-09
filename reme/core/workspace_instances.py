"""Trusted, in-process workspace selection. No service, plugins, models, or background jobs.

A lease is the publish fence. Keep it throughout disk publication, refresh, and
any rollback. A failed refresh blocks reads; restoring disk and refreshing again
inside that lease is allowed. An unprovable rollback must quarantine the instance.
"""

import asyncio
import os
import stat
import unicodedata
from collections.abc import AsyncIterator, Callable, Iterable, Iterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path

from .application import Application
from ..components.memory_storage.local import LocalMemoryStorage
from ..constants import MAX_FILE_READ_BYTES, WINDOWS_RESERVED_DEVICE_NAMES
from ..steps.file_io._file_io import write_file_safe
from ..utils.async_utils import complete_in_thread, finish_cleanup
from ..utils.files.file_sync import sync_directory, sync_file

_READ = "memory:read"
_WRITE = "memory:write"
_PUBLISH = (_WRITE, "memory:import", "memory:import_revert")
_NATIVE_METADATA = "metadata/workspace-index"


@dataclass(frozen=True)
class WorkspaceDefinition:
    workspace_id: str
    root: Path
    kind: str = "workspace"
    legacy_workspace_ids: frozenset[str] = frozenset()

    def __post_init__(self):
        object.__setattr__(self, "root", Path(self.root))
        object.__setattr__(self, "legacy_workspace_ids", frozenset(self.legacy_workspace_ids))


@dataclass(frozen=True)
class WorkspaceContext:
    workspace_id: str
    actor_id: str
    capabilities: frozenset[str]
    binding_revision: int = 1
    session_id: str | None = None
    task_id: str | None = None
    request_id: str = ""

    def __post_init__(self):
        object.__setattr__(self, "capabilities", frozenset(self.capabilities))


def _name(value: str):
    if (not value or value in {".", ".."} or value.strip() != value or value.endswith(".")
            or unicodedata.normalize("NFC", value) != value
            or value.split(".", 1)[0].upper() in WINDOWS_RESERVED_DEVICE_NAMES
            or any(ord(c) < 32 or c in '<>:"/\\|?*' for c in value)):
        raise ValueError(f"noncanonical name: {value!r}")


def _stat(path: Path):
    """Never traverse a symlink, junction or other reparse point."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) and info.st_nlink == 1)):
        raise PermissionError(f"unsafe linked or special path: {path}")
    return info


def _root(path: Path):
    if not path.is_absolute() or path == Path(path.anchor) or path.anchor.startswith("\\\\"):
        raise ValueError("workspace must be an absolute local directory")
    for parent in (*reversed(path.parents), path):
        if parent.name:
            _name(parent.name)
        info = _stat(parent)
        if info is not None and not stat.S_ISDIR(info.st_mode):
            raise NotADirectoryError(parent)
    if path.resolve() != path or (os.name == "nt" and str(path.resolve())[2:] != str(path)[2:]):
        raise ValueError(f"noncanonical workspace root: {path}")


def _child(parent: Path, name: str) -> Path:
    _name(name)
    key = name.casefold()
    siblings = os.listdir(parent) if parent.exists() else ()
    if any(unicodedata.normalize("NFC", s).casefold() == key and s != name for s in siblings):
        raise PermissionError(f"ambiguous workspace path: {name}")
    path = parent / name
    info = _stat(path)
    if os.name == "nt" and info is not None and name not in siblings:
        raise PermissionError(f"noncanonical workspace path: {name}")
    return path


def _walk(parent: Path):
    if _stat(parent) is None:
        return
    seen = set()
    for entry in parent.iterdir():
        _name(entry.name)
        key = entry.name.casefold()
        if key in seen:
            raise PermissionError(f"ambiguous path under {parent}")
        seen.add(key)
        info = _stat(entry)
        if info is None:
            raise FileNotFoundError(entry)
        if stat.S_ISDIR(info.st_mode):
            yield from _walk(entry)
        else:
            yield entry


def _lock_root(definition: WorkspaceDefinition) -> LocalMemoryStorage:
    root = definition.root
    _root(root)
    if any((parent / "metadata/managed-memory/workspace-id").exists() for parent in root.parents):
        raise PermissionError("workspace nested inside an owned root")
    root.mkdir(parents=True, exist_ok=True)
    metadata = _child(root, "metadata")
    private = _child(metadata, "managed-memory")
    marker = _child(private, "workspace-id")
    identity = definition.workspace_id.encode("utf-8")
    first_claim = not marker.exists()
    if first_claim:
        # No implicit adoption, even after an interrupted first claim. mkdir
        # elects just one initializer before constructing any SQLite journals.
        if any(root.iterdir()):
            raise PermissionError("cannot adopt an unmarked nonempty workspace")
        metadata.mkdir(mode=0o700)
    elif marker.read_bytes() != identity:
        raise PermissionError("root belongs to another workspace")
    # Phase 1 uses SQLite here as well. Check existing files before SQLite opens them.
    for _ in _walk(private):
        pass
    storage = LocalMemoryStorage(root)
    storage.acquire_service()
    try:
        if first_claim:
            if set(root.iterdir()) != {metadata}:
                raise PermissionError("workspace contents changed during first claim")
            with marker.open("xb") as handle:
                handle.write(identity)
                handle.flush()
                sync_file(handle.fileno())
            for directory in (private, metadata, root):
                sync_directory(directory)
        elif marker.read_bytes() != identity:
            raise PermissionError("root belongs to another workspace")
        return storage
    except BaseException:
        storage.release_service()
        raise


def _validate_metadata(root: Path):
    for _ in _walk(_child(_child(root, "metadata"), "workspace-index")):
        pass


def _application(root: Path) -> Application:
    for directory in ("digest", "daily", "session", "mem_session", "resource"):
        _child(root, directory)
    _validate_metadata(root)
    return Application(
        embedded=True, workspace_dir=str(root), metadata_dir=_NATIVE_METADATA, enable_logo=False, log_to_file=False,
        components={
            "tokenizer": {"default": {"backend": "regex"}},
            "keyword_index": {"default": {"backend": "bm25", "tokenizer": "default"}},
            "file_graph": {"default": {"backend": "local"}},
            "tag_index": {"default": {"backend": "local"}},
            "file_chunker": {"markdown": {"backend": "markdown", "supported_extensions": ["md"]}},
            "file_store": {"default": {"backend": "local", "embedding_store": "", "tag_index": "default"}},
        },
        jobs={
            name: {"backend": "base", "enable_serve": False, "steps": [{"backend": step}]}
            for name, step in (("update", "update_index_step"), ("search", "bm25_search_step"))
        },
    )


@dataclass
class _Resident:
    definition: WorkspaceDefinition
    storage: LocalMemoryStorage
    identity: tuple[int, int]
    app: Application | None = None
    dirty: bool = True
    quarantined: bool = False
    close_failed: bool = False

    def validate_root(self):
        root = self.definition.root
        _root(root)
        info = root.stat()
        if (info.st_dev, info.st_ino) != self.identity:
            raise PermissionError("workspace root identity changed")

    def documents(self):
        root = self.definition.root
        _validate_metadata(root)
        return {
            p.relative_to(root).as_posix()
            for scope in ("digest", "daily") for p in _walk(_child(root, scope)) if p.suffix.lower() == ".md"
        }

    async def reconcile(self):
        """Do not trust mtime equality across transactional installs or rollback."""
        retry = self.dirty
        self.dirty = True
        self.validate_root()
        sources = await complete_in_thread(self.documents)
        store = self.app.context.components["file_store"]["default"]
        if retry:
            # On cold start / interrupted refresh even graph membership may be stale.
            await store.clear()
        indexed = {node.path for node in await store.get_nodes()}
        changes = [{"path": p, "change": "modified"} for p in sorted(sources)]
        changes.extend({"path": p, "change": "deleted"} for p in sorted(indexed - sources))
        if changes:
            response = await self.app.run_job("update", changes=changes)
            if not response.success or len(response.answer) != len(changes):
                raise RuntimeError(f"native index refresh failed: {response.answer}")
        else:
            await store.dump()
        self.dirty = False


class WorkspaceInstance:
    """Capability-bound handle valid only in the task and lifetime of one lease."""

    def __init__(self, state: _Resident, capability: str):
        self._state = state
        self._capability = capability
        self._task = asyncio.current_task()

    @property
    def definition(self) -> WorkspaceDefinition:
        return self._state.definition

    def _check(self, *caps: str, dirty_ok=False):
        if self._task is None or asyncio.current_task() is not self._task or self._capability not in caps:
            raise PermissionError("operation requires its active workspace lease")
        if self._state.quarantined or (self._state.dirty and not dirty_ok):
            raise RuntimeError("workspace not ready")
        self._state.validate_root()

    def quarantine(self):
        if self._task is None or asyncio.current_task() is not self._task:
            raise PermissionError("quarantine requires an active lease")
        self._state.quarantined = True

    async def refresh(self):
        self._check(*_PUBLISH, dirty_ok=True)
        await finish_cleanup(self._state.reconcile())

    def _document(self, path: str, *, write=False) -> Path:
        if not isinstance(path, str):
            raise ValueError("expected a logical document path")
        parts = path.split("/")
        if len(parts) < 2 or parts[0] not in ("daily", "digest") or not parts[-1].lower().endswith(".md"):
            raise PermissionError("only daily and digest Markdown documents are accessible")
        if write and (self.definition.kind == "shared" or (parts[0] == "digest" and parts[1].casefold() == "harnmem")):
            raise PermissionError("archive and imported digest paths are reserved")
        target = self.definition.root
        for part in parts:
            target = _child(target, part)
        return target

    def iter_documents(self) -> Iterator[tuple[str, bytes]]:
        """Stream indexed-source bytes to a trusted import duplicate check."""
        self._check("memory:import")
        root = self.definition.root
        for scope in ("daily", "digest"):
            for path in _walk(_child(root, scope)):
                self._check("memory:import")
                if path.suffix.lower() == ".md":
                    logical = path.relative_to(root).as_posix()
                    snapshot = self._state.storage.read_production(logical)
                    if snapshot.content is None:
                        raise FileNotFoundError(logical)
                    yield logical, snapshot.content

    async def load(self, logical_path: str) -> bytes:
        self._check(_READ)
        self._document(logical_path)
        snapshot = await complete_in_thread(self._state.storage.read_production, logical_path)
        if snapshot.content is None:
            raise FileNotFoundError(logical_path)
        return snapshot.content

    async def save(self, logical_path: str, content: bytes):
        self._check(_WRITE)
        target = self._document(logical_path, write=True)
        if not isinstance(content, bytes):
            raise TypeError("content must be bytes")
        expected = _stat(target)
        # A cancellation can arrive after the atomic install. Do not admit readers
        # until this generation is demonstrably indexed (or explicitly unloaded).
        self._state.dirty = True
        await write_file_safe(target, content, expected_version=expected, max_bytes=MAX_FILE_READ_BYTES)
        await self.refresh()

    async def search(self, query: str, limit: int = 5) -> list[dict]:
        self._check(_READ)
        if not isinstance(query, str) or not query.strip() or type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("expected a nonempty query and limit in [1, 100]")
        response = await finish_cleanup(self._state.app.run_job("search", query=query, limit=limit))
        if not response.success:
            raise RuntimeError(f"native BM25 search failed: {response.answer}")
        return response.metadata["results"]


class WorkspaceRegistry:
    """One event loop, lazy startup, bounded idle LRU and explicit unload."""

    def __init__(self, definitions: Iterable[WorkspaceDefinition], *, recover: Callable[[WorkspaceDefinition], None],
                 max_resident: int = 4):
        if type(max_resident) is not int or max_resident < 1 or not callable(recover):
            raise ValueError("invalid capacity or recovery hook")
        self._definitions = {}
        self._locks = {}
        seen_ids = set()
        roots = []
        for d in definitions:
            for name in (d.workspace_id, *(d.legacy_workspace_ids - {d.workspace_id})):
                _name(name)
                if name.casefold() in seen_ids:
                    raise ValueError(f"duplicate workspace ID or alias: {name}")
                seen_ids.add(name.casefold())
            if d.kind not in {"workspace", "shared"} or (d.kind == "shared") != (d.workspace_id == "legacy-shared"):
                raise ValueError("shared archive must be named legacy-shared")
            _root(d.root)
            key = tuple(part.casefold() for part in d.root.parts)
            if any(key[:len(other)] == other or other[:len(key)] == key for other in roots):
                raise ValueError("duplicate or nested workspace roots")
            roots.append(key)
            self._definitions[d.workspace_id] = d
            self._locks[d.workspace_id] = asyncio.Lock()
        self._recover = recover
        self._max_resident = max_resident
        self._resident: dict[str, _Resident | None] = {}
        self._closed = False
        self._users = dict.fromkeys(self._definitions, 0)

    async def _open(self, d):
        while len(self._resident) >= self._max_resident:
            victim = next((key for key, state in self._resident.items()
                           if state and not (state.dirty or state.quarantined or self._users[key]
                                             or self._locks[key].locked())), None)
            if victim is None:
                raise RuntimeError("workspace_capacity: no healthy idle workspace to evict")
            async with self._locks[victim]:
                await self._unload_locked(victim)
        self._resident[d.workspace_id] = None  # reserve capacity before the first await
        try:
            storage = await asyncio.to_thread(_lock_root, d)
            try:
                info = d.root.stat()
                state = _Resident(d, storage, (info.st_dev, info.st_ino))
            except BaseException:
                storage.release_service()
                raise
            self._resident[d.workspace_id] = state
            await complete_in_thread(self._recover, d)
            state.validate_root()
            state.app = _application(d.root)
            await state.app.start()
            await finish_cleanup(state.reconcile())
            return state
        except BaseException:
            await finish_cleanup(self._unload_locked(d.workspace_id))
            raise

    @asynccontextmanager
    async def lease(self, context: WorkspaceContext, capability: str) -> AsyncIterator[WorkspaceInstance]:
        if not isinstance(context, WorkspaceContext) or not context.actor_id.strip() or not capability or (
            capability not in context.capabilities
        ):
            raise PermissionError("workspace capability required")
        d = self._definitions[context.workspace_id]
        key = d.workspace_id
        self._users[key] += 1  # queued leases also protect a workspace from eviction
        try:
            async with self._locks[key]:
                if self._closed:
                    raise RuntimeError("workspace registry closed")
                state = self._resident.get(key) or await finish_cleanup(self._open(d))
                if state.quarantined or state.dirty:
                    raise RuntimeError("workspace not ready: unload and recover")
                state.validate_root()
                instance = WorkspaceInstance(state, capability)
                try:
                    yield instance
                finally:
                    instance._task = None
                    self._resident[key] = self._resident.pop(key)  # most recently used
        finally:
            self._users[key] -= 1

    async def _unload_locked(self, workspace_id):
        state = self._resident.get(workspace_id)
        if state is not None:
            if state.close_failed:
                raise RuntimeError("workspace shutdown failed; service restart required")
            try:
                if state.app is not None:
                    state.validate_root()
                    await complete_in_thread(_validate_metadata, state.definition.root)
                    await state.app.close()
                state.storage.release_service()
            except BaseException:
                state.close_failed = state.quarantined = True
                raise
        self._resident.pop(workspace_id, None)

    async def unload(self, workspace_id: str):
        async with self._locks[workspace_id]:
            await finish_cleanup(self._unload_locked(workspace_id))

    async def close(self):
        self._closed = True
        await finish_cleanup(self._close_all())

    async def _close_all(self):
        failures = []
        for key in self._definitions:
            try:
                await self.unload(key)
            except Exception as exc:
                failures.append(exc)
        if failures:
            raise ExceptionGroup("workspace shutdown failures", failures)
