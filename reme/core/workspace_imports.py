"""Create-only workspace imports under a host-owned exclusive workspace lease.

Journal and staging files live outside the index roots. Recovery runs under the
writer lock before indexing. File identity checks assume that same-root writers
honor that lock; no portable compare-and-unlink exists for an uncooperative OS writer.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import stat
import tempfile
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

import yaml

MAX_ITEMS = 25
MAX_BYTES = 8 * 1024 * 1024
_HASH = re.compile(r"[a-f0-9]{64}")
_NAME = r"mem_[0-9A-HJKMNP-TV-Z]{20}"
_PATH = re.compile(rf"digest/harnmem/(shared|project|workspace_user)/({_NAME})\.md")
_STATES = {"prepared", "approved", "publishing", "rolled_back", "committed", "reverting", "reverted"}
_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
Refresh = Callable[[], Awaitable[Any]]


class ImportConflictError(ValueError):
    """The reviewed plan no longer applies, or another file owns the destination."""


class FatalImportError(RuntimeError):
    """Recovery or index reconciliation cannot be proven safe; quarantine the workspace."""


@dataclass(frozen=True)
class ImportItem:
    """A canonical destination, normalized Markdown bytes, and original-file digest."""

    path: str
    content: bytes
    source_sha256: str


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _json(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def _is_hash(value: object) -> bool:
    return isinstance(value, str) and _HASH.fullmatch(value) is not None


def _text(value: str, name: str, limit: int = 1024) -> None:
    if not isinstance(value, str) or not value.strip() or len(value) > limit or "\x00" in value:
        raise ValueError(f"invalid {name}")


def _target(path: str) -> re.Match:
    match = _PATH.fullmatch(path) if isinstance(path, str) else None
    if match is None:
        raise ValueError("invalid import destination")
    return match


def provenance(item: ImportItem) -> tuple[str, str | None]:
    """Validate a document and return its source scope and legacy workspace ID."""
    scope, identifier = _target(item.path).groups()
    if not _is_hash(item.source_sha256):
        raise ValueError("invalid original source SHA-256")
    if not isinstance(item.content, bytes) or not item.content or len(item.content) > MAX_BYTES:
        raise ValueError("invalid Markdown byte length")
    try:
        text = item.content.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("Markdown must be normalized UTF-8 LF") from exc
    if "\r" in text or "\x00" in text or not text.startswith("---\n"):
        raise ValueError("Markdown must be normalized UTF-8 LF with frontmatter")
    end = re.search(r"^---\n", text[4:], re.MULTILINE)
    if end is None:
        raise ValueError("missing frontmatter delimiter")
    header, body = text[4 : 4 + end.start()], text[4 + end.end() :]
    keys = {
        "harnmem_id",
        "harnmem_scope",
        "harnmem_workspace_id",
        "harnmem_source_path",
        "harnmem_body_sha256",
    }
    try:
        # Compose only the top-level scalar provenance. Avoid constructing arbitrary
        # nested YAML values and reject duplicate/merged provenance definitions.
        tree = yaml.compose(header, Loader=yaml.SafeLoader)
        if not isinstance(tree, yaml.MappingNode):
            raise ValueError("frontmatter must be a mapping")
        fields: dict[str, str | None] = {}
        for key, value in tree.value:
            if not isinstance(key, yaml.ScalarNode) or key.tag != "tag:yaml.org,2002:str":
                raise ValueError("invalid frontmatter key")
            if key.value not in keys:
                continue
            if key.value in fields or not isinstance(value, yaml.ScalarNode):
                raise ValueError("ambiguous provenance field")
            if value.tag == "tag:yaml.org,2002:str":
                fields[key.value] = value.value
            elif value.tag == "tag:yaml.org,2002:null":
                fields[key.value] = None
            else:
                raise ValueError("invalid provenance value")
    except (yaml.YAMLError, RecursionError) as exc:
        raise ValueError("invalid Markdown frontmatter") from exc
    if fields.keys() != keys or fields["harnmem_id"] != identifier or fields["harnmem_scope"] != scope:
        raise ValueError("missing or mismatched import provenance")
    legacy = fields["harnmem_workspace_id"]
    if scope == "shared":
        if legacy is not None:
            raise ValueError("shared provenance cannot have a legacy workspace")
        source = f"shared/{identifier}.md"
    else:
        if not isinstance(legacy, str) or not legacy.strip() or legacy in (".", "..") or re.search(r"[/\\:\x00-\x1f]", legacy):
            raise ValueError("invalid legacy workspace ID")
        origin = f"projects/{legacy}" if scope == "project" else "user"
        source = f"ws/{legacy}/memories/{origin}/{identifier}.md"
    if fields["harnmem_source_path"] != source or fields["harnmem_body_sha256"] != _sha(body.encode("utf-8")):
        raise ValueError("source path or body SHA-256 does not match provenance")
    return scope, legacy


def manifest_sha256(items: Sequence[ImportItem]) -> str:
    """Hash the sorted path/content/source SHA-256 triples using canonical JSON."""
    return _sha(_json(sorted((item.path, _sha(item.content), item.source_sha256) for item in items)))


def _ordered(items: Sequence[ImportItem]) -> tuple[ImportItem, ...]:
    if not 1 <= len(items) <= MAX_ITEMS:
        raise ValueError(f"import requires 1–{MAX_ITEMS} files")
    if any(not isinstance(item, ImportItem) or not isinstance(item.content, bytes) for item in items):
        raise ValueError("invalid import item")
    if sum(len(item.content) for item in items) > MAX_BYTES:
        raise ValueError("import byte limit exceeded")
    paths = set()
    for item in items:
        provenance(item)
        if item.path in paths:
            raise ValueError("duplicate import destination")
        paths.add(item.path)
    return tuple(sorted(items, key=lambda item: item.path))


def _sync_dir(path: Path) -> None:
    if os.name != "nt":
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def _replace(source: Path, destination: Path) -> None:
    if os.name == "nt":
        # Windows does not support fsync on directories. Ask NTFS for a
        # write-through same-volume journal rename in addition to file fsync.
        import ctypes
        from ctypes import wintypes

        move = ctypes.WinDLL("kernel32", use_last_error=True).MoveFileExW
        move.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD)
        move.restype = wintypes.BOOL
        if not move(str(source), str(destination), 0x1 | 0x8):  # REPLACE_EXISTING | WRITE_THROUGH
            raise ctypes.WinError(ctypes.get_last_error())
    else:
        os.replace(source, destination)
    _sync_dir(destination.parent)


def _version(info: os.stat_result) -> list[int]:
    if info.st_ino == 0:
        raise ImportConflictError("filesystem does not report stable file identity")
    # On Windows, lstat().st_ctime_ns exposes creation time while fstat()
    # exposes last-change time. NTFS file IDs plus volume, byte length and
    # write time are stable across path/handle queries and hardlink changes.
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def _plain(info: os.stat_result, *, directory: bool = False) -> bool:
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    return kind(info.st_mode) and not (getattr(info, "st_file_attributes", 0) & _REPARSE)


def _child(parent: Path, name: str, *, directory: bool = False, mkdir: bool = False) -> Path:
    path = parent / name
    try:
        info = path.lstat()
    except FileNotFoundError:
        if mkdir:
            path.mkdir()
            _sync_dir(parent)
        return path
    if not _plain(info, directory=directory):
        raise ImportConflictError(f"unsafe path entry: {name}")
    # On case-insensitive filesystems lstat can also succeed on a case or
    # DOS short-name alias. On case-sensitive filesystems reject case twins.
    names = [entry.name for entry in parent.iterdir() if entry.name.casefold() == name.casefold()]
    if names != [name]:
        raise ImportConflictError(f"noncanonical path entry: {name}")
    return path


def _missing_alias(parent: Path, name: str) -> None:
    if parent.is_dir() and any(entry.name.casefold() == name.casefold() for entry in parent.iterdir()):
        raise ImportConflictError(f"noncanonical path entry: {name}")


@dataclass(frozen=True)
class _File:
    version: list[int]
    sha256: str
    links: int
    equal: bool

    @property
    def size(self) -> int:
        return self.version[2]


def _file(path: Path, expected: bytes | None = None, *, links: tuple[int, ...] = (1,)) -> _File | None:
    try:
        before = path.lstat()
    except FileNotFoundError:
        return None
    if not _plain(before) or before.st_nlink not in links:
        raise ImportConflictError(f"unsafe file or link count: {path.name}")
    digest = hashlib.sha256()
    equal = expected is not None and len(expected) == before.st_size
    offset = 0
    with path.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        if _version(opened) != _version(before) or opened.st_nlink != before.st_nlink:
            raise ImportConflictError(f"file changed while opening: {path.name}")
        while chunk := stream.read(128 * 1024):
            digest.update(chunk)
            if equal and chunk != expected[offset : offset + len(chunk)]:
                equal = False
            offset += len(chunk)
        after = os.fstat(stream.fileno())
    if (
        offset != before.st_size
        or _version(after) != _version(before)
        or _version(path.lstat()) != _version(before)
        or path.lstat().st_nlink != before.st_nlink
    ):
        raise ImportConflictError(f"file changed while reading: {path.name}")
    return _File(_version(after), digest.hexdigest(), before.st_nlink, equal)


class ImportJournal:
    """Durable workspace journal. All operations require gateway serialization."""

    def __init__(self, root: Path):
        self.root = Path(root)
        self.directory = self.root / "metadata" / "workspace-imports"

    def _folder(self, *, create: bool = False) -> Path:
        try:
            if not _plain(self.root.lstat(), directory=True):
                raise ImportConflictError("workspace root is a link or invalid directory")
            meta = _child(self.root, "metadata", directory=True, mkdir=create)
            return _child(meta, "workspace-imports", directory=True, mkdir=create)
        except (OSError, ValueError) as exc:
            raise FatalImportError("unsafe import journal directory") from exc

    def _path(self, logical: str, *, create: bool = False) -> Path:
        _target(logical)
        cursor = self.root
        for segment in logical.split("/")[:-1]:
            if not (cursor / segment).exists():
                _missing_alias(cursor, segment)
            cursor = _child(cursor, segment, directory=True, mkdir=create)
        name = logical.rsplit("/", 1)[1]
        if not (cursor / name).exists():
            _missing_alias(cursor, name)
        return _child(cursor, name)

    def _record_path(self, import_id: str) -> Path:
        if not _is_hash(import_id):
            raise ValueError("invalid import ID")
        return self._folder() / f"{import_id}.json"

    def _load(self, import_id: str) -> dict | None:
        path = self._record_path(import_id)
        try:
            info = path.lstat()
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise FatalImportError("failed to locate import record") from exc
        try:
            if not _plain(info) or info.st_nlink != 1 or info.st_size > 2 * MAX_BYTES + 1024 * 1024:
                raise ValueError("invalid journal file")
            envelope = json.loads(path.read_bytes())
            record = envelope["record"]
            if (
                envelope["sha256"] != _sha(_json(record))
                or record["import_id"] != import_id
                or record["schema"] != 1
                or record["state"] not in _STATES
                or not _is_hash(record["proposal_hash"])
            ):
                raise ValueError("invalid journal checksum or schema")
        except (OSError, ValueError, TypeError, KeyError, RecursionError) as exc:
            raise FatalImportError(f"cannot read import record: {import_id}") from exc
        return record

    def _required(self, import_id: str) -> dict:
        record = self._load(import_id)
        if record is None:
            raise ValueError("unknown import ID")
        return record

    def _write(self, record: dict) -> None:
        folder = self._folder(create=True)
        data = _json({"record": record, "sha256": _sha(_json(record))})
        fd, name = tempfile.mkstemp(prefix=".record-", suffix=".tmp", dir=folder)
        temporary = Path(name)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            _replace(temporary, folder / f"{record['import_id']}.json")
        finally:
            temporary.unlink(missing_ok=True)

    @staticmethod
    def _view(record: dict) -> dict:
        return {
            "import_id": record["import_id"],
            "proposal_hash": record["proposal_hash"],
            "manifest_sha256": record["proposal_hash"],
            "state": record["state"],
            "items": [
                {key: row[key] for key in ("path", "sha256", "size", "source_sha256", "planned_status")}
                for row in record["items"]
            ],
        }

    def get(self, import_id: str) -> dict | None:
        """Read a summary and any durable receipt without exposing staged bytes."""
        record = self._load(import_id)
        if record is None:
            return None
        result = self._view(record)
        if "receipt" in record:
            result["receipt"] = record["receipt"]
        if "revert_receipt" in record:
            result["revert_receipt"] = record["revert_receipt"]
        return result

    @staticmethod
    def _items(record: dict) -> tuple[ImportItem, ...]:
        try:
            rows = record["items"]
            items = tuple(
                ImportItem(row["path"], base64.b64decode(row["content"], validate=True), row["source_sha256"])
                for row in rows
            )
            if (
                _ordered(items) != items
                or manifest_sha256(items) != record["proposal_hash"]
                or any(row["sha256"] != _sha(item.content) or row["size"] != len(item.content)
                       for row, item in zip(rows, items))
            ):
                raise ValueError("staged manifest mismatch")
        except (ValueError, TypeError, KeyError) as exc:
            raise FatalImportError("invalid sealed import payload") from exc
        return items

    def review_items(self, import_id: str) -> tuple[ImportItem, ...]:
        """Return the checked sealed items to the trusted host for duplicate screening."""
        return self._items(self._required(import_id))

    def _plan(self, items: Sequence[ImportItem]) -> list[dict]:
        result = []
        for item in items:
            file = _file(self._path(item.path), item.content)
            if file is not None and not file.equal:
                raise ImportConflictError(f"existing destination has different bytes: {item.path}")
            result.append({
                "path": item.path,
                "sha256": _sha(item.content),
                "size": len(item.content),
                "source_sha256": item.source_sha256,
                "planned_status": "created" if file is None else "already_present",
                "before": None if file is None else file.version,
            })
        return result

    def preview(self, items: Sequence[ImportItem]) -> dict:
        """Return a read-only plan for the canonical manifest."""
        items = _ordered(items)
        view = {"proposal_hash": manifest_sha256(items), "items": self._plan(items), "import_id": None, "state": "preview"}
        return self._view(view)

    def prepare(self, items: Sequence[ImportItem], *, idempotency_key: str, manifest_sha256: str, actor: str) -> dict:
        """Seal bytes, manifest and current versions in a durable idempotent proposal."""
        _text(idempotency_key, "idempotency key", 256)
        _text(actor, "actor")
        items = _ordered(items)
        if manifest_sha256 != _sha(_json([(item.path, _sha(item.content), item.source_sha256) for item in items])):
            raise ValueError("manifest SHA-256 mismatch")
        import_id = _sha(_json(["workspace-import/v1", idempotency_key]))
        record = self._load(import_id)
        if record is not None:
            if record["proposal_hash"] != manifest_sha256:
                raise ImportConflictError("idempotency key has a different sealed manifest")
            if record["state"] in {"rolled_back", "committed", "reverting", "reverted"}:
                return self.get(import_id)
            return self._view(record)
        rows = self._plan(items)
        for row, item in zip(rows, items):
            row["content"] = base64.b64encode(item.content).decode("ascii")
        record = {"schema": 1, "import_id": import_id, "proposal_hash": manifest_sha256,
                  "state": "prepared", "items": rows, "actor": actor}
        self._write(record)
        return self._view(record)

    def approve(self, import_id: str, *, proposal_hash: str, actor: str, reason: str) -> dict:
        """Bind one approval to the sealed proposal. Retrying returns the original ID."""
        _text(actor, "actor")
        _text(reason, "reason")
        record = self._required(import_id)
        if proposal_hash != record["proposal_hash"]:
            raise ImportConflictError("proposal hash mismatch")
        if "approval" not in record:
            if record["state"] != "prepared":
                raise ImportConflictError("proposal is no longer awaiting approval")
            self._items(record)
            record.update(state="approved", approval={"approval_id": uuid4().hex, "actor": actor, "reason": reason})
            self._write(record)
        return {"approval_id": record["approval"]["approval_id"], "state": record["state"]}

    def _slot(self, record: dict, index: int, mode: str) -> Path:
        name = f"{record['import_id']}.{index}.{mode}"
        return _child(self._folder(), name)

    def _stage(self, stage: Path, content: bytes) -> _File:
        with stage.open("xb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        _sync_dir(stage.parent)
        file = _file(stage, content)
        if file is None or not file.equal:
            raise FatalImportError("staged file does not match sealed bytes")
        return file

    @staticmethod
    def _same(file: _File | None, version: list[int], *, strict: bool = True) -> bool:
        return file is not None and (file.version == version if strict else file.version[:4] == version[:4])

    def _check_before(self, record: dict, items: Sequence[ImportItem]) -> None:
        for row, item in zip(record["items"], items):
            current = _file(self._path(item.path), item.content)
            if row["before"] is None:
                if current is not None:
                    raise ImportConflictError(f"destination appeared after review: {item.path}")
            elif not self._same(current, row["before"]) or not current.equal:
                raise ImportConflictError(f"existing destination changed after review: {item.path}")

    def _remove(self, path: Path, expected: _File) -> None:
        # Recheck immediately before unlink. The host excludes competing managed writers.
        leaf = path.lstat()
        if not _plain(leaf) or _version(leaf) != expected.version or leaf.st_nlink != expected.links:
            raise FatalImportError(f"ownership changed before unlink: {path.name}")
        path.unlink()
        _sync_dir(path.parent)

    @staticmethod
    def _link(source: Path, destination: Path) -> None:
        os.link(source, destination)
        _sync_dir(destination.parent)

    def _commit_file(self, record: dict, index: int, row: dict, item: ImportItem) -> None:
        target = self._path(item.path, create=True)
        stage = self._slot(record, index, "publish")
        row.update(stage_version=self._stage(stage, item.content).version, step="installing")
        self._write(record)
        try:
            self._link(stage, target)
        except FileExistsError as exc:
            row["step"] = "competed"
            self._write(record)
            raise ImportConflictError(f"destination won by another writer: {item.path}") from exc
        row["step"] = "installed"
        self._write(record)
        private = _file(stage, item.content, links=(2,))
        public = _file(self._path(item.path), item.content, links=(2,))
        if not self._same(private, row["stage_version"], strict=False) or not self._same(public, private.version):
            raise FatalImportError(f"cannot prove staged link ownership: {item.path}")
        if not private.equal or not public.equal:
            raise FatalImportError(f"published bytes changed: {item.path}")
        self._remove(stage, private)
        public = _file(self._path(item.path), item.content)
        if not self._same(public, row["stage_version"], strict=False) or not public.equal:
            raise FatalImportError(f"installed file changed: {item.path}")
        row.update(after=public.version, step="detached")
        self._write(record)

    def _check_committed_files(self, record: dict, items: Sequence[ImportItem]) -> None:
        for row, item in zip(record["items"], items):
            file = _file(self._path(item.path), item.content)
            if not self._same(file, row.get("after", row["before"])) or not file.equal:
                raise ImportConflictError(f"destination version or bytes changed: {item.path}")

    async def _repair_index(self, record: dict, refresh: Refresh, *, publishing: bool) -> None:
        # Keep the intent durable until the restored tree is visible to the index.
        try:
            if publishing:
                self._undo_publish(record)
            else:
                self._undo_revert(record)
            await refresh()
            record["state"] = "rolled_back" if publishing else "committed"
            self._write(record)
        except BaseException as exc:
            raise FatalImportError(f"cannot restore workspace after failed {record['state']}") from exc

    async def commit(self, import_id: str, *, approval_id: str, actor: str, refresh: Refresh) -> dict:
        """Publish the approved batch and persist its receipt after index refresh."""
        _text(actor, "actor")
        record = self._required(import_id)
        if not isinstance(approval_id, str) or record.get("approval", {}).get("approval_id") != approval_id:
            raise ValueError("approval does not match proposal")
        if record["state"] == "committed":
            return record["receipt"]
        if record["state"] != "approved":
            raise ImportConflictError("proposal is no longer committable")
        items = self._items(record)
        self._check_before(record, items)
        record.update(state="publishing", commit_actor=actor, commit_id=uuid4().hex)
        self._write(record)
        try:
            for index, (row, item) in enumerate(zip(record["items"], items)):
                if row["before"] is None:
                    self._commit_file(record, index, row, item)
            self._check_committed_files(record, items)
            generation = await refresh()
            self._check_committed_files(record, items)
        except BaseException:
            await self._repair_index(record, refresh, publishing=True)
            raise
        receipt = {"import_id": import_id, "commit_id": record["commit_id"], "state": "committed",
                   "index_generation": generation, "files": [
                       {"path": row["path"], "sha256": row["sha256"], "size": row["size"],
                        "outcome": row["planned_status"], "version": row.get("after", row["before"])}
                       for row in record["items"]
                   ]}
        record.update(state="committed", receipt=receipt)
        try:
            self._write(record)
        except BaseException as exc:
            # A failed write-through call can be ambiguous about the commit point.
            raise FatalImportError("cannot establish the durable commit point") from exc
        return receipt

    def _undo_publish(self, record: dict) -> None:
        removals = []
        for index, (row, item) in enumerate(zip(record["items"], self._items(record))):
            if row["before"] is not None:
                continue
            stage = self._slot(record, index, "publish")
            private = _file(stage, item.content, links=(1, 2))
            step = row.get("step")
            if step is None:
                # Crash while writing staging, before any link was attempted.
                if private is not None:
                    if private.links != 1:
                        raise FatalImportError(f"unlogged staging link: {item.path}")
                    removals.append((stage, private))
                continue
            identity = row["stage_version"]
            if private is not None and (not self._same(private, identity, strict=False) or not private.equal):
                raise FatalImportError(f"staging identity or bytes changed: {item.path}")
            if step != "competed":
                target = self._path(item.path)
                public = _file(target, item.content, links=(1, 2))
                if public is not None and self._same(public, identity, strict=False):
                    if not public.equal or (private is None and public.links != 1) or (private is not None and public.links != 2):
                        raise FatalImportError(f"cannot prove ownership for rollback: {item.path}")
                    if step == "detached" and not self._same(public, row["after"]):
                        raise FatalImportError(f"installed version changed before rollback: {item.path}")
                    removals.append((target, public))
                elif (public is not None and step != "installing") or (private is not None and private.links != 1):
                    raise FatalImportError(f"cannot identify installed destination: {item.path}")
            if private is not None:
                removals.append((stage, None))
        # Validate all paths first. A public unlink changes the private link count
        # and can change ctime, so check stage identity again before removing it.
        for path, file in removals:
            if file is not None:
                self._remove(path, file)
            else:
                current = _file(path)
                if current is None:
                    raise FatalImportError("staging evidence disappeared; recovery required")
                self._remove(path, current)

    def verify(self, import_id: str) -> dict:
        """Hash actual destination bytes regardless of the last receipt state."""
        record = self._required(import_id)
        files = []
        for item in self._items(record):
            file = _file(self._path(item.path), item.content)
            files.append({"path": item.path, "expected_sha256": _sha(item.content),
                          "actual_sha256": file.sha256 if file else None, "size": file.size if file else None,
                          "matches": file.equal if file else False})
        return {"import_id": import_id, "state": record["state"], "files": files}

    def _revert_file(self, record: dict, index: int, row: dict, item: ImportItem) -> None:
        target = self._path(item.path)
        public = _file(target, item.content)
        if not self._same(public, row["after"]) or not public.equal:
            raise ImportConflictError(f"destination changed during revert: {item.path}")
        stage = self._slot(record, index, "revert")
        self._link(target, stage)
        private = _file(stage, item.content, links=(2,))
        public = _file(self._path(item.path), item.content, links=(2,))
        if not self._same(private, row["after"], strict=False) or not self._same(public, private.version):
            raise FatalImportError(f"cannot establish revert staging ownership: {item.path}")
        if not private.equal or not public.equal:
            raise FatalImportError(f"destination bytes changed during revert: {item.path}")
        self._remove(target, public)

    def _cleanup_revert_staging(self, record: dict) -> None:
        for index, (row, item) in enumerate(zip(record["items"], self._items(record))):
            if row["before"] is not None:
                continue
            stage = self._slot(record, index, "revert")
            private = _file(stage, item.content)
            if private is not None:
                if not self._same(private, row["after"], strict=False) or not private.equal:
                    raise FatalImportError(f"revert staging identity changed: {item.path}")
                self._remove(stage, private)

    def _cleanup_revert_staging(self, record: dict) -> None:
        for index, (row, item) in enumerate(zip(record["items"], self._items(record))):
            if row["before"] is not None:
                continue
            stage = self._slot(record, index, "revert")
            private = _file(stage, item.content)
            if private is not None:
                if not self._same(private, row["after"], strict=False) or not private.equal:
                    raise FatalImportError(f"revert staging identity changed: {item.path}")
                self._remove(stage, private)

    def _undo_revert(self, record: dict) -> None:
        operations = []
        for index, (row, item) in enumerate(zip(record["items"], self._items(record))):
            if row["before"] is not None:
                continue
            target = self._path(item.path)
            stage = self._slot(record, index, "revert")
            public = _file(target, item.content, links=(1, 2))
            private = _file(stage, item.content, links=(1, 2))
            if private is None:
                if not self._same(public, row["after"], strict=False) or not public.equal or public.links != 1:
                    raise FatalImportError(f"missing revert rollback evidence: {item.path}")
            elif (
                not self._same(private, row["after"], strict=False)
                or not private.equal
                or (public is None and private.links != 1)
                or (public is not None and (public.links != 2 or not self._same(public, private.version) or not public.equal))
            ):
                raise FatalImportError(f"cannot prove revert rollback ownership: {item.path}")
            operations.append((row, item, target, stage, public, private))
        for row, item, target, stage, public, private in operations:
            if private is not None:
                if public is None:
                    self._link(stage, self._path(item.path, create=True))
                    private = _file(stage, item.content, links=(2,))
                    if not self._same(private, row["after"], strict=False) or not private.equal:
                        raise FatalImportError(f"restored link changed: {item.path}")
                self._remove(stage, private)
            restored = _file(self._path(item.path), item.content)
            if not self._same(restored, row["after"], strict=False) or not restored.equal:
                raise FatalImportError(f"restored file changed: {item.path}")
            row["after"] = restored.version  # link/unlink can legitimately advance ctime

    async def revert(self, import_id: str, *, commit_id: str, actor: str, reason: str, refresh: Refresh) -> dict:
        """Remove only files owned by this commit after checking the entire write set."""
        _text(actor, "actor")
        _text(reason, "reason")
        record = self._required(import_id)
        if not isinstance(commit_id, str) or record.get("commit_id") != commit_id:
            raise ValueError("commit does not match proposal")
        if record["state"] == "reverted":
            return record["revert_receipt"]
        if record["state"] != "committed":
            raise ImportConflictError("import is not committed")
        items = self._items(record)
        for row, item in zip(record["items"], items):
            if row["before"] is None:
                public = _file(self._path(item.path), item.content)
                if not self._same(public, row["after"]) or not public.equal:
                    raise ImportConflictError(f"destination version or bytes changed: {item.path}")
        record.update(state="reverting", revert_actor=actor, revert_reason=reason, revert_id=uuid4().hex)
        self._write(record)
        try:
            for index, (row, item) in enumerate(zip(record["items"], items)):
                if row["before"] is None:
                    self._revert_file(record, index, row, item)
            generation = await refresh()
            for row, item in zip(record["items"], items):
                if row["before"] is None and _file(self._path(item.path)) is not None:
                    raise ImportConflictError(f"destination reappeared during revert: {item.path}")
        except BaseException:
            await self._repair_index(record, refresh, publishing=False)
            raise
        receipt = {"import_id": import_id, "revert_id": record["revert_id"], "state": "reverted",
                   "index_generation": generation, "files": [
                       {"path": row["path"], "sha256": row["sha256"],
                        "outcome": "removed" if row["before"] is None else "already_present"}
                       for row in record["items"]
                   ]}
        record.update(state="reverted", revert_receipt=receipt)
        try:
            self._write(record)
            self._cleanup_revert_staging(record)
        except BaseException as exc:
            raise FatalImportError("cannot establish the durable revert point") from exc
        return receipt

    def recover(self) -> None:
        """Restore interrupted batches before startup indexing under the writer lock."""
        folder = self._folder()
        if not folder.exists():
            return
        try:
            for path in sorted(folder.glob("*.json")):
                record = self._required(path.stem)
                if record["state"] == "publishing":
                    self._undo_publish(record)
                    record["state"] = "rolled_back"
                    self._write(record)
                elif record["state"] == "reverting":
                    self._undo_revert(record)
                    record["state"] = "committed"
                    self._write(record)
                elif record["state"] == "reverted":
                    self._cleanup_revert_staging(record)
        except FatalImportError:
            raise
        except (OSError, ValueError, TypeError, KeyError) as exc:
            raise FatalImportError("import recovery could not establish workspace integrity") from exc
