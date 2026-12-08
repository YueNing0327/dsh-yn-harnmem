"""Local managed writes with durable SQLite intents and atomic file replacement."""

import base64
import json
import os
import sqlite3
import stat
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4
from weakref import WeakSet

from . import ABSENT, FileSnapshot, StagedChange, StorageConflict, WriteContext, canonical_json, digest_bytes
from ...constants import MAX_FILE_READ_BYTES, WINDOWS_RESERVED_DEVICE_NAMES
from ...enumeration import DreamBucketEnum

_BUCKETS = frozenset(bucket.value for bucket in DreamBucketEnum)



def _image(snapshot):
    content = snapshot.content
    return dict(path=snapshot.path, version=list(snapshot.version),
                bytes=base64.b64encode(content).decode() if content is not None else None)


def _content(image):
    return None if image["bytes"] is None else base64.b64decode(image["bytes"])


def _sync_dir(path):
    if os.name != "nt":
        descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


class DenyApproval:
    """Application jobs cannot act as operators by default."""

    def authorize(self, actor, action):
        raise PermissionError(f"operator authorization is required for {action}")


class LocalMemoryStorage:
    """Serialize cooperating publishers on one workspace journal."""

    def __init__(self, workspace, *, digest_dir="digest", metadata_dir="metadata", policy=None, create=True):
        self.workspace = Path(workspace).resolve()
        self.digest_dir = self._normalize(digest_dir)
        self.private = self._target(f"{metadata_dir}/managed-memory")
        if self.private.is_relative_to(self.workspace / self.digest_dir):
            raise ValueError("managed memory journal must be outside the digest directory")
        self.database = self._target(f"{metadata_dir}/managed-memory/journal.sqlite3")
        if create:
            self.private.mkdir(mode=0o700, parents=True, exist_ok=True)
        elif not self.database.is_file():
            raise FileNotFoundError(f"managed memory journal does not exist: {self.database}")
        self.policy = policy if policy is not None else DenyApproval()
        self._contexts = WeakSet()
        self._service_lock = None
        with self._transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, record TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, record TEXT NOT NULL)")

    def acquire_service(self):
        """Keep a single Dream service per workspace; operators use the separate journal lock."""
        if self._service_lock is not None:
            return
        lock_path = self._target(f"{self.private.relative_to(self.workspace).as_posix()}/service.sqlite3")
        owner = sqlite3.connect(lock_path, timeout=0, check_same_thread=False)
        try:
            owner.execute("BEGIN EXCLUSIVE")
        except sqlite3.OperationalError as exc:
            owner.close()
            raise RuntimeError("cannot acquire the managed memory service lock") from exc
        self._service_lock = owner

    def release_service(self):
        if self._service_lock is not None:
            self._service_lock.close()
            self._service_lock = None

    @contextmanager
    def _transaction(self):
        self._target(self.database.relative_to(self.workspace).as_posix())
        db = sqlite3.connect(self.database, timeout=30)
        try:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")
            with db:
                yield db
        finally:
            db.close()

    @staticmethod
    def _normalize(path):
        raw = str(path).replace("\\", "/")
        parts = raw.split("/")
        if any(
            not part or part in (".", "..") or part != part.strip() or part.endswith(".")
            or any(char in '<>:"|?*' or ord(char) < 32 for char in part)
            or part.split(".", 1)[0].upper() in WINDOWS_RESERVED_DEVICE_NAMES
            for part in parts
        ):
            raise ValueError(f"invalid managed path: {path!r}")
        return raw

    def _target(self, path):
        target = self.workspace
        for part in self._normalize(path).split("/"):
            candidate = target / part
            if target.is_dir() and os.name == "nt":
                # Reject aliases, including alternate case and DOS short names.
                if (candidate.exists() or candidate.is_symlink()) and part not in os.listdir(target):
                    raise PermissionError(f"noncanonical managed path: {path}")
            target = candidate
            try:
                attributes = target.lstat()
            except FileNotFoundError:
                continue
            if stat.S_ISLNK(attributes.st_mode) or getattr(attributes, "st_file_attributes", 0) & 0x400:
                raise PermissionError(f"links are forbidden in managed paths: {path}")
        return target

    @staticmethod
    def _snapshot(target, path):
        try:
            first = target.lstat()
        except FileNotFoundError:
            return FileSnapshot(path, None, ABSENT)
        if not stat.S_ISREG(first.st_mode) or first.st_nlink != 1 or getattr(first, "st_file_attributes", 0) & 0x400:
            raise PermissionError(f"managed path must be a regular, unlinked file: {path}")
        with target.open("rb") as stream:
            data = stream.read(MAX_FILE_READ_BYTES + 1)
            observed = os.fstat(stream.fileno())
        if len(data) > MAX_FILE_READ_BYTES:
            raise ValueError(f"managed file exceeds read limit: {path}")
        identity = ("st_dev", "st_ino", "st_mtime_ns", "st_size", "st_mode", "st_nlink")
        if any(getattr(first, key) != getattr(observed, key) for key in identity) or len(data) != observed.st_size:
            raise StorageConflict(f"file changed during read: {path}")
        version = (digest_bytes(data), observed.st_dev, observed.st_ino, observed.st_mtime_ns)
        return FileSnapshot(path, data, version)

    def read_production(self, path):
        target = self._target(path)
        if target.is_relative_to(self.private):
            raise PermissionError("managed journal is private")
        return self._snapshot(target, path)

    def version(self, path):
        return self.read_production(path).version

    def begin(self, run_id, unit_id, attempt_id, source_versions, scope):
        if not scope.workspace_id or scope.scope not in ("shared", "project", "workspace_user"):
            raise ValueError("invalid managed workspace scope")
        if scope.bucket not in _BUCKETS:
            raise ValueError("invalid managed digest bucket")
        context = WriteContext(run_id, unit_id, attempt_id, dict(source_versions),
                               scope.workspace_id, scope.scope, scope.bucket)
        self._contexts.add(context)
        return context

    def _require(self, context):
        if context not in self._contexts or not context.active:
            raise PermissionError("unknown or closed managed memory write context")

    def read_view(self, context, path):
        self._require(context)
        path = self._normalize(path)
        if path in context.changes:
            return context.changes[path].after
        if path not in context.snapshots:
            context.snapshots[path] = self.read_production(path)
        return context.snapshots[path]

    def _bucket(self, path):
        prefix = self.digest_dir + "/"
        parts = path.removeprefix(prefix).split("/")
        if not path.startswith(prefix) or len(parts) < 2 or parts[0] not in _BUCKETS or not path.endswith(".md"):
            raise PermissionError(f"outside managed Dream buckets: {path}")
        return parts[0]

    def write_target(self, context, path):
        self._require(context)
        try:
            path = self._normalize(path)
            if not Path(path).suffix:
                path += ".md"
            bucket = self._bucket(path)
            self._target(path)
            before = self.read_view(context, path)
            if not before.exists and bucket != context.bucket:
                raise PermissionError(f"new digest must be in {context.bucket}: {path}")
            if context.changes and path not in context.changes:
                raise PermissionError("one digest target is allowed per Dream unit")
            return path
        except (ValueError, OSError):
            context.invalid = True
            raise

    def save(self, context, path, content_bytes, *, expected_version, operation):
        path = self.write_target(context, path)
        view = self.read_view(context, path)
        if view.version != expected_version:
            context.invalid = True
            raise StorageConflict(f"staged version conflict: {path}")
        if operation not in ("write", "edit", "frontmatter_update") or len(content_bytes) > MAX_FILE_READ_BYTES:
            context.invalid = True
            raise ValueError("unsupported managed operation or file size")
        after = FileSnapshot(path, content_bytes, (digest_bytes(content_bytes),))
        change = StagedChange(context.snapshots[path], after)
        context.changes[path] = change
        return change

    @staticmethod
    def _get(db, proposal_id):
        row = db.execute("SELECT record FROM proposals WHERE id = ?", (proposal_id,)).fetchone()
        return json.loads(row[0]) if row else None

    @staticmethod
    def _put(db, record):
        db.execute("INSERT OR REPLACE INTO proposals VALUES (?, ?)", (record["id"], canonical_json(record)))

    @staticmethod
    def _require_record(db, proposal_id):
        record = LocalMemoryStorage._get(db, proposal_id)
        if record is None:
            raise ValueError(f"unknown proposal: {proposal_id}")
        return record

    def find(self, idempotency_key):
        with self._transaction() as db:
            return self._get(db, digest_bytes(idempotency_key.encode()))

    def plan(self, plan_id, record=None):
        """Read or seal a Dream extraction plan without replacing an existing plan."""
        with self._transaction() as db:
            if record is not None:
                db.execute("INSERT OR IGNORE INTO plans VALUES (?, ?)", (plan_id, canonical_json(record)))
            row = db.execute("SELECT record FROM plans WHERE id = ?", (plan_id,)).fetchone()
            return json.loads(row[0]) if row else None

    def plans(self):
        with self._transaction() as db:
            return [json.loads(row[0]) for row in db.execute("SELECT record FROM plans")]

    def submit(self, context, *, receipt, idempotency_key):
        self._require(context)
        if context.invalid or len(context.changes) != 1:
            raise ValueError("attempt must contain one valid staged digest")
        change = next(iter(context.changes.values()))
        if (
            receipt["action"] not in ("CREATE", "CORROBORATE", "REFINE", "CORRECT")
            or receipt["target_path"] != change.after.path
            or (receipt["action"] == "CREATE") == change.before.exists
        ):
            raise ValueError("Dream receipt does not match the staged change")
        if change.before.content == change.after.content:
            raise ValueError("Dream receipt contains no effective change")
        payload = dict(before=_image(change.before), after=_image(change.after), receipt=receipt,
                       sources=context.source_versions, workspace_id=context.workspace_id, scope=context.scope)
        record = dict(id=digest_bytes(idempotency_key.encode()), hash=digest_bytes(canonical_json(payload)),
                      status="pending_approval", **payload)
        with self._transaction() as db:
            prior = self._get(db, record["id"])
            if prior:
                if prior["hash"] != record["hash"]:
                    raise StorageConflict("proposal key already sealed with different content")
                return prior
            self._put(db, record)
        return record

    def list_proposals(self, filter=None, *, actor):
        self.policy.authorize(actor, "list")
        with self._transaction() as db:
            records = [json.loads(row[0]) for row in db.execute("SELECT record FROM proposals ORDER BY id")]
        return [record for record in records if not filter or record["status"] == filter]

    def get_proposal(self, proposal_id, *, actor):
        self.policy.authorize(actor, "show")
        with self._transaction() as db:
            return self._require_record(db, proposal_id)

    def before_image(self, proposal_id, path, *, actor):
        before = self.get_proposal(proposal_id, actor=actor)["before"]
        if path != before["path"]:
            raise ValueError("path does not belong to this proposal")
        return FileSnapshot(path, _content(before), tuple(before["version"]))

    def decide(self, proposal_id, *, proposal_hash, decision, actor, reason):
        self.policy.authorize(actor, decision)
        if decision not in ("approve", "reject") or not reason.strip():
            raise ValueError("a valid decision and reason are required")
        with self._transaction() as db:
            record = self._require_record(db, proposal_id)
            if record["hash"] != proposal_hash:
                raise StorageConflict("proposal hash mismatch")
            prior = record.get("decision")
            if prior:
                if prior["decision"] == decision and prior["actor"] == actor:
                    return prior
                raise StorageConflict("proposal already decided")
            receipt = dict(id=uuid4().hex, proposal_id=proposal_id, proposal_hash=proposal_hash,
                           decision=decision, actor=actor, reason=reason, time=datetime.now(timezone.utc).isoformat())
            record.update(decision=receipt, status="approved" if decision == "approve" else "rejected")
            self._put(db, record)
            return receipt

    def commit(self, proposal_id, *, approval_id):
        with self._transaction() as db:
            record = self._require_record(db, proposal_id)
            decision = record.get("decision", {})
            if decision.get("id") != approval_id or decision.get("decision") != "approve":
                raise PermissionError("publication requires the proposal's approval")
            if "commit" in record:
                return record["commit"]
            if record["status"] == "approved":
                record.update(status="committing", operation_id=uuid4().hex)
                self._put(db, record)
        return self._complete(proposal_id, "committing")

    def revert(self, commit_id, *, actor, reason):
        self.policy.authorize(actor, "undo")
        if not reason.strip():
            raise ValueError("an undo reason is required")
        with self._transaction() as db:
            row = db.execute(
                "SELECT record FROM proposals WHERE json_extract(record, '$.commit.id') = ?", (commit_id,),
            ).fetchone()
            if not row:
                raise ValueError(f"unknown commit: {commit_id}")
            record = json.loads(row[0])
            if "revert" in record:
                return record["revert"]
            if record["status"] == "committed":
                record.update(status="reverting", operation_id=uuid4().hex,
                              undo=dict(actor=actor, reason=reason, time=datetime.now(timezone.utc).isoformat()))
                record.pop("prepared", None)
                self._put(db, record)
        return self._complete(record["id"], "reverting")

    @staticmethod
    def _artifact(record, target):
        return target.parent / f".reme-managed-{record['operation_id']}.tmp"

    def _cleanup_artifact(self, record):
        if "prepared" not in record:
            return
        try:
            target = self._target(record["after"]["path"])
            artifact = self._artifact(record, target)
            if self._snapshot(artifact, "").version == tuple(record["prepared"]):
                artifact.unlink(missing_ok=True)
                _sync_dir(artifact.parent)
        except (ValueError, OSError):
            # Leave the artifact for review if its path or identity is unsafe.
            return

    def _prepare(self, proposal_id, status):
        """Persist the identity of the payload before it can become visible."""
        with self._transaction() as db:
            record = self._require_record(db, proposal_id)
            reverting = status == "reverting"
            image = record["before"] if reverting else record["after"]
            if record["status"] != status or "prepared" in record:
                return
            content = _content(image)
            path = record["after"]["path"]
            expected = tuple(record["commit"]["version"] if reverting else record["before"]["version"])
            try:
                self._bucket(path)
                target = self._target(path)
                if self._snapshot(target, path).version != expected:
                    raise StorageConflict(f"target version conflict: {path}")
                if content is None:
                    record["prepared"] = record["commit"]["version"]
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    artifact = self._artifact(record, target)
                    artifact.unlink(missing_ok=True)
                    with artifact.open("xb") as stream:
                        stream.write(content)
                        stream.flush()
                        os.fsync(stream.fileno())
                    _sync_dir(target.parent)
                    record["prepared"] = list(self._snapshot(artifact, "").version)
            except (ValueError, PermissionError, NotADirectoryError) as exc:
                record.update(error=str(exc), status="revert_conflict" if reverting else "conflict")
            self._put(db, record)

    def _complete(self, proposal_id, status):
        self._prepare(proposal_id, status)
        reverting = status == "reverting"
        result_key = "revert" if reverting else "commit"
        with self._transaction() as db:
            record = self._require_record(db, proposal_id)
            if result_key in record:
                return record[result_key]
            if record["status"] != status:
                raise StorageConflict(record.get("error", f"cannot complete {status}"))
            path = record["after"]["path"]
            image = record["before"] if reverting else record["after"]
            expected = tuple(record["commit"]["version"] if reverting else record["before"]["version"])
            prepared = tuple(record["prepared"])
            removing = image["bytes"] is None
            try:
                self._bucket(path)
                target = self._target(path)
                artifact = self._artifact(record, target)
                current = self._snapshot(target, path).version
                artifact_version = self._snapshot(artifact, "").version
                applied = (
                    current == ABSENT and artifact_version == prepared if removing
                    else current == prepared and artifact_version == ABSENT
                )
                if not applied:
                    if current != expected:
                        raise StorageConflict(f"target version conflict: {path}")
                    if not reverting and any(self.version(src) != tuple(ver) for src, ver in record["sources"].items()):
                        raise StorageConflict("source version conflict")
                    if removing:
                        if artifact_version != ABSENT:
                            raise StorageConflict("unexpected undo artifact")
                        os.replace(target, artifact)
                    else:
                        if artifact_version != prepared:
                            raise StorageConflict("prepared payload identity conflict")
                        os.replace(artifact, target)
                _sync_dir(target.parent)
            except (ValueError, PermissionError, NotADirectoryError) as exc:
                record.update(error=str(exc), status="revert_conflict" if reverting else "conflict")
                self._put(db, record)
            else:
                receipt = dict(id=record["operation_id"], proposal_id=proposal_id, path=path,
                               version=list(ABSENT if removing else prepared))
                record[result_key] = receipt
                record["status"] = "reverted" if reverting else "committed"
                self._put(db, record)
        if record["status"] in ("conflict", "revert_conflict"):
            if not removing:
                self._cleanup_artifact(record)
            raise StorageConflict(record["error"])
        if removing:
            self._cleanup_artifact(record)
        return receipt

    def recover(self):
        with self._transaction() as db:
            records = [json.loads(row[0]) for row in db.execute("SELECT record FROM proposals")]
        recovered, conflicts = [], []
        for record in records:
            if record["status"] in ("committing", "reverting"):
                try:
                    recovered.append(self._complete(record["id"], record["status"]))
                except StorageConflict as exc:
                    conflicts.append({"id": record["id"], "error": str(exc)})
            elif record["status"] in ("conflict", "revert_conflict") or (
                record["status"] == "reverted" and record["before"]["version"] == list(ABSENT)
            ):
                self._cleanup_artifact(record)
        return dict(recovered=recovered, conflicts=conflicts)
