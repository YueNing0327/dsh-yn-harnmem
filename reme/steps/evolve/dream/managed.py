"""Durable Dream plan identity and source checkpoint eligibility."""

from ....components.memory_storage import StorageConflict, WriteScope, canonical_json, digest_bytes
from ....enumeration import DreamBucketEnum
from ....schema import FileNode


MANAGED_AGENT_OPTIONS = {
    "sandbox": "read-only",
    "builtin_tools": [],
    "mcp_servers": {},
    "skills": [],
}


def bucket_for(unit):
    try:
        return DreamBucketEnum(unit.get("bucket")).value
    except ValueError:
        return DreamBucketEnum.WIKI.value


def scope_for(step, workspace, bucket):
    config = step.app_context.app_config
    return WriteScope(config.memory_workspace_id or str(workspace), config.memory_scope, bucket)


def unit_key(scope, unit, versions):
    values = [scope.workspace_id, scope.scope, scope.bucket, unit.get("name"), sorted(versions.items())]
    return digest_bytes(canonical_json(values))


def source_text(storage, path, versions):
    """Return precisely the captured source version or invalidate the attempt."""
    snapshot = storage.read_production(path)
    if snapshot.version != tuple(versions[path]) or not snapshot.exists:
        raise StorageConflict(f"Dream source version changed: {path}")
    return snapshot.content.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")


def plan_nodes(storage, plan):
    """Return checkpoint nodes when the complete plan is settled at the scanned versions."""
    state = plan["state"]
    if state["errors"]:
        return []
    for key in plan["unit_keys"]:
        record = storage.find(key)
        if not record or record["status"] not in ("committed", "rejected", "reverted", "revert_conflict"):
            return []
    processed = set(state["processed_paths"] or [])
    deferred = set(plan["versions"]) - processed
    nodes = []
    for path, version in plan["versions"].items():
        if path not in processed:
            continue
        if any(
            path == f"{state['daily_dir']}/{day}.md"
            and any(item.startswith(f"{state['daily_dir']}/{day}/") for item in deferred)
            for day in state["dates"]
        ):
            continue
        try:
            current = storage.version(path)
        except (ValueError, OSError):
            continue
        if current == tuple(version):
            nodes.append(FileNode(path=path, st_mtime=state["existing"][path]))
    return nodes


async def recover_checkpoints(storage, catalog):
    """Repair catalog progress from sealed plans and durable operator receipts."""
    latest = {node.path: node.st_mtime for node in await catalog.get_nodes()}
    nodes = {}
    for plan in storage.plans():
        for node in plan_nodes(storage, plan):
            if node.st_mtime != latest.get(node.path):
                nodes[node.path] = node
    if nodes:
        await catalog.upsert(list(nodes.values()))
        await catalog.dump()
    return nodes
