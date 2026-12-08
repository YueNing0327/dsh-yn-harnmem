"""Host-owned staging, approval and publication of managed memory."""

import json
from dataclasses import dataclass, field
from hashlib import sha256
from typing import Literal, Protocol


FileVersion = tuple[str, int, int, int] | tuple[str]
ABSENT: FileVersion = ("absent",)


@dataclass(frozen=True)
class WriteScope:
    workspace_id: str
    scope: Literal["shared", "project", "workspace_user"]
    bucket: str


@dataclass(frozen=True)
class FileSnapshot:
    path: str
    content: bytes | None
    version: FileVersion

    @property
    def exists(self) -> bool:
        return self.content is not None


@dataclass(frozen=True)
class StagedChange:
    before: FileSnapshot
    after: FileSnapshot


@dataclass(eq=False)
class WriteContext:
    run_id: str
    unit_id: str
    attempt_id: str
    source_versions: dict[str, FileVersion]
    workspace_id: str
    scope: Literal["shared", "project", "workspace_user"]
    bucket: str
    snapshots: dict[str, FileSnapshot] = field(default_factory=dict)
    changes: dict[str, StagedChange] = field(default_factory=dict)
    invalid: bool = False
    active: bool = True


class StorageConflict(ValueError):
    """The requested action cannot safely proceed against current state."""


class ApprovalPolicy(Protocol):
    def authorize(self, actor: str, action: str) -> None: ...


class MemoryStorage(Protocol):
    def begin(self, run_id, unit_id, attempt_id, source_versions, scope: WriteScope) -> WriteContext: ...
    def read_view(self, context: WriteContext, path: str) -> FileSnapshot: ...
    def version(self, path: str) -> FileVersion: ...
    def save(self, context, path, content_bytes, *, expected_version, operation) -> StagedChange: ...
    def before_image(self, proposal_id, path, *, actor) -> FileSnapshot: ...
    def submit(self, context, *, receipt, idempotency_key) -> dict: ...
    def list_proposals(self, filter=None, *, actor) -> list[dict]: ...
    def get_proposal(self, proposal_id, *, actor) -> dict: ...
    def decide(self, proposal_id, *, proposal_hash, decision, actor, reason) -> dict: ...
    def commit(self, proposal_id, *, approval_id) -> dict: ...
    def revert(self, commit_id, *, actor, reason) -> dict: ...
    def recover(self) -> dict: ...
    def write_target(self, context, path) -> str: ...
    def find(self, idempotency_key) -> dict | None: ...
    def plan(self, plan_id, record=None) -> dict | None: ...
    def plans(self) -> list[dict]: ...
    def read_production(self, path: str) -> FileSnapshot: ...


def storage_for(step) -> MemoryStorage | None:
    """Resolve the application-owned storage, failing closed when configured."""
    app = getattr(step, "app_context", None)
    config = getattr(app, "app_config", None)
    if getattr(config, "managed_memory_writes", False) is not True:
        return None
    storage = getattr(app, "memory_storage", None)
    if storage is None:
        raise RuntimeError("managed memory writes require an application storage")
    return storage


def tool_view(step, *, writing=False):
    """Extract the opaque context injected by the host, never from model schema."""
    storage = storage_for(step)
    if storage is None:
        return None
    context = step.context.get("_memory_write_context")
    if context is None and not writing:
        return None
    if not isinstance(context, WriteContext):
        raise PermissionError("managed memory write context is required")
    return storage, context


def digest_bytes(content: bytes) -> str:
    return sha256(content).hexdigest()


def canonical_json(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
