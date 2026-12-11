"""Resolve watch rules from Job inputs or the selected catalog."""

from pathlib import Path
from typing import TYPE_CHECKING

from ...utils.files.file_watch import WatchRule, build_watch_rules

if TYPE_CHECKING:
    from ...schema import ApplicationConfig
    from ...components.file_catalog import BaseFileCatalog
    from ...core.context import RuntimeContext


def build_context_watch_rules(
    app_config: "ApplicationConfig | None",
    workspace_path: Path,
    context: "RuntimeContext",
    catalog: "BaseFileCatalog | None" = None,
) -> list[WatchRule]:
    """Keep explicit Job rules; otherwise use the selected catalog's shared scope."""
    if "watch_dirs" not in context and catalog is not None:
        return catalog.watch_rules
    if app_config is None:
        return []
    watch_dirs: list[str] = context.get("watch_dirs", [])
    watch_suffixes: list[str] = context.get("watch_suffixes", [])
    watch_filenames: list[str] = context.get("watch_filenames", [])
    if not watch_dirs:
        return []
    return build_watch_rules(
        app_config,
        workspace_path,
        watch_dirs=watch_dirs,
        watch_suffixes=watch_suffixes,
        watch_filenames=watch_filenames,
    )

def managed_index_job(app_context):
    """Return the configured watched store and its startup scan options."""
    from ...components.file_store import LocalFileStore
    from ...enumeration import ComponentEnum

    job = app_context.app_config.jobs.get("index_update_loop")
    if job is None or not job.enabled or not job.steps:
        return None
    initial = job.steps[0]
    options = initial.model_dump(exclude={"backend"})
    if initial.backend != "init_changes_step" or options.get("monitor_type") != "file_store":
        return None
    name = options.get("monitor_name", "default")
    store = app_context.components.get(ComponentEnum.FILE_STORE, {}).get(name)
    if not isinstance(store, LocalFileStore) or not store.transactional_index_enabled:
        return None
    return job, options, name
