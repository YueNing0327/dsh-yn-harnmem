"""Common helpers for workspace file operations."""

from collections.abc import AsyncIterator, Iterable
from contextlib import asynccontextmanager
from pathlib import Path

from ._path import check_path_permission, display_path, gate_md, resolve_path
from ..base_step import BaseStep
from ...utils.files.file_watch import build_watch_rules, match_file
from ...utils.files.path_lock import get_path_lock


@asynccontextmanager
async def frontmatter_target(
    workspace_path: Path,
    path: str,
    allowed_paths: object,
) -> AsyncIterator[tuple[Path | None, dict]]:
    """Yield a locked Markdown target or its path error payload."""
    workspace = Path(workspace_path or ".").resolve()
    target, error = resolve_path(workspace, path)
    payload = {"path": path}
    if error or target is None:
        payload["error"] = error or "invalid path"
        yield None, payload
        return

    original_target = target
    target, is_md = gate_md(target)
    if not check_path_permission(workspace, target, allowed_paths):
        payload["error"] = "no permission to update this file"
        yield None, payload
    else:
        async with await get_path_lock(target):
            if not target.is_file():
                payload["error"] = f"{display_path(workspace, target)} not found"
            elif not is_md:
                payload["error"] = "not markdown"
            yield None if "error" in payload else target, payload
    if target != original_target:
        payload["resolved_path"] = display_path(workspace, target)


class _FileIOStep(BaseStep):
    """Preserve the file-operation failure envelope without changing its payload."""

    async def _index_file_changes(self, paths: Iterable[str | Path]) -> None:
        """Await the watched index before acknowledging changes to managed files."""
        if self.app_context is None:
            return
        from ..index._watch_rules import managed_index_job
        from ..index.update_changes import UpdateIndexStep

        settings = managed_index_job(self.app_context)
        if settings is None:
            return
        job, _, name = settings
        config = self.app_context.app_config
        watch = job.model_extra or {}
        rules = build_watch_rules(
            config, self.workspace_path,
            watch_dirs=watch.get("watch_dirs", []),
            watch_suffixes=watch.get("watch_suffixes", []),
            watch_filenames=watch.get("watch_filenames", []),
        )
        changes = []
        for path in paths:
            candidate = Path(path)
            target = candidate if candidate.is_absolute() else self.workspace_path / candidate
            if match_file(str(target), rules):
                changes.append({"change": "modified" if target.is_file() else "deleted", "path": str(target)})
        if not changes:
            return
        response = await UpdateIndexStep(app_context=self.app_context, file_store=name, persist=True)(changes=changes)
        if not response.success or not response.answer:
            raise RuntimeError(f"File changes reached disk but indexing failed: {response.answer}")

    def _fail(self, message: str, **meta) -> None:
        assert self.context is not None
        self.context.response.success = False
        self.context.response.answer = f"Error: {message}"
        self.context.response.metadata.update(meta)
