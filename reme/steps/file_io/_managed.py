"""Managed file-tool view and guards for direct mutation entry points."""

from pathlib import Path

from ._file_io import _decode_known_file
from ...components.memory_storage import storage_for, tool_view
from ...constants import MAX_FILE_READ_BYTES


def _protected(step, target, *, writing=False):
    storage = storage_for(step)
    if storage is None:
        return False
    config = step.app_context.app_config
    workspace = Path(config.workspace_dir).resolve()
    journal = (workspace / config.metadata_dir / "managed-memory").resolve()
    digest = (workspace / config.digest_dir).resolve()
    return target.is_relative_to(journal) or (
        writing and (journal.is_relative_to(target) or target.is_relative_to(digest) or digest.is_relative_to(target))
    )


def guard_direct_write(step, *targets):
    if any(_protected(step, target, writing=True) for target in targets):
        raise PermissionError("managed memory paths require a staged operation")


def guard_read(step, target):
    if _protected(step, target):
        raise PermissionError("managed memory journal is private")


def managed_target(step, raw, workspace):
    """Validate the original spelling before generic path resolution follows aliases."""
    view = tool_view(step, writing=True)
    if view is None:
        return None, None
    storage, context = view
    if workspace.resolve() != Path(step.app_context.app_config.workspace_dir).resolve():
        context.invalid = True
        raise PermissionError("file tool workspace differs from the managed workspace")
    path = storage.write_target(context, raw)
    target = workspace.resolve() / path
    guard_read(step, target)
    return view, target


def read_snapshot(view, workspace, target):
    storage, context = view
    return storage.read_view(context, target.relative_to(workspace.resolve()).as_posix())


def decode_snapshot(snapshot, target, *, complete=True):
    data = snapshot.content
    if data is None:
        raise FileNotFoundError(target)
    if complete and len(data) > MAX_FILE_READ_BYTES:
        raise ValueError("managed file exceeds read limit")
    return _decode_known_file(data, target.suffix, errors="strict" if complete else "replace")


def stage(view, snapshot, text, encoding, operation):
    storage, context = view
    return storage.save(context, snapshot.path, text.encode(encoding), expected_version=snapshot.version,
                        operation=operation)
