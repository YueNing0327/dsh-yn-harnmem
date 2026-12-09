"""Acceptance at the trusted operator boundary, not just the storage primitives."""

import hashlib
import secrets

import pytest
import yaml

from reme.core.workspace_gateway import WorkspaceGateway, scoped_manifest_sha256
from reme.core.workspace_imports import ImportItem


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


def policy(tmp_path):
    rows = [("uploader", ["a"], ["memory:import"]), ("reviewer", ["a"], ["memory:import_approve"]),
            ("reader", ["a", "b"], ["memory:read"]), ("operator", ["a"], ["memory:import_revert"])]
    keys = {actor: secrets.token_hex(32) for actor, _, _ in rows}
    return keys, {"workspaces": [{"workspace_id": wid, "root": str(tmp_path / wid), "kind": "workspace",
                                  "legacy_workspace_ids": ["p-" + wid]} for wid in ("a", "b")],
                  "administrators": [{"actor_id": actor, "workspaces": ids, "capabilities": caps,
                                      "token_sha256": _sha(keys[actor].encode())} for actor, ids, caps in rows]}


def note(scope="project", workspace="p-a"):
    ident = "mem_" + "0" * 20
    body = "gatewayalpha quartz\n"
    source = f"ws/{workspace}/memories/projects/{workspace}/{ident}.md"
    if scope == "shared":
        workspace, source = None, f"shared/{ident}.md"
    old = {"id": ident, "project": workspace, "scope": scope, "status": "active", "sensitive": False,
           "schema": 2, "title": "alpha", "description": "test"}
    fields = {"name": "alpha", "description": "test", "tags": [], "migration_source": "harnmem", "harnmem": old,
              "harnmem_id": ident, "harnmem_scope": scope, "harnmem_workspace_id": workspace,
              "harnmem_source_path": source, "harnmem_body_sha256": _sha(body.encode())}
    data = ("---\n" + yaml.safe_dump(fields, sort_keys=False) + "---\n" + body).encode()
    return ImportItem(f"digest/harnmem/{scope}/{ident}.md", data, _sha(b"source"))


def test_policy_rejects_ambiguous_mapping_before_mount(tmp_path):
    _, cfg = policy(tmp_path)
    cfg["workspaces"][1]["legacy_workspace_ids"] = ["p-a"]
    with pytest.raises(ValueError, match="ambiguous"):
        WorkspaceGateway(cfg)
    assert list(tmp_path.iterdir()) == []


@pytest.mark.asyncio
async def test_authorize_before_mount_and_keep_admin_capabilities_separate(tmp_path):
    keys, cfg = policy(tmp_path)
    g = WorkspaceGateway(cfg)
    try:
        for key, wid in (("invalid", "a"), (keys["uploader"], "b"), (keys["reader"], "a")):
            with pytest.raises(PermissionError):
                await g.preview(key, wid, [note()])
        with pytest.raises(PermissionError):
            await g.approve(keys["uploader"], "a", "missing", proposal_hash="0" * 64, reason="test")
        with pytest.raises(PermissionError):
            await g.commit(keys["reviewer"], "a", "missing", approval_id="ignored")
        with pytest.raises(PermissionError):
            await g.revert(keys["reader"], "a", "missing", commit_id="ignored", reason="test")
        assert not (tmp_path / "a" / "digest").exists()
    finally:
        await g.close()


@pytest.mark.asyncio
async def test_scoped_review_commit_read_and_revert(tmp_path):
    keys, cfg = policy(tmp_path)
    g = WorkspaceGateway(cfg)
    item = note()
    try:
        for wrong in (note(workspace="p-b"), note(scope="shared")):
            with pytest.raises(PermissionError, match="not assigned"):
                await g.preview(keys["uploader"], "a", [wrong])
        preview = await g.preview(keys["uploader"], "a", [item])
        hashed = scoped_manifest_sha256("a", [item])
        assert hashed != scoped_manifest_sha256("b", [item])
        assert preview["manifest_sha256"] == hashed
        assert not (tmp_path / "a" / item.path).exists()
        proposal = await g.prepare(keys["uploader"], "a", [item], idempotency_key="review-1", manifest_sha256=hashed)
        pid = proposal["import_id"]
        review = await g.inspect(keys["reviewer"], "a", pid)
        assert review["proposal_hash"] == proposal["proposal_hash"]
        with pytest.raises(ValueError, match="review hash"):
            await g.approve(keys["reviewer"], "a", pid, proposal_hash=hashed, reason="unscoped")
        decision = await g.approve(keys["reviewer"], "a", pid, proposal_hash=proposal["proposal_hash"], reason="reviewed")
        # An operator introduces another document with this ID after approval. The
        # final fence must re-inventory before installing any approved bytes.
        duplicate = tmp_path / "a" / "daily" / "manual.md"
        duplicate.write_bytes(item.content)
        with pytest.raises(ValueError, match="legacy id already assigned"):
            await g.commit(keys["uploader"], "a", pid, approval_id=decision["approval_id"])
        assert not (tmp_path / "a" / item.path).exists()
        duplicate.unlink()
        receipt = await g.commit(keys["uploader"], "a", pid, approval_id=decision["approval_id"])
        assert receipt["workspace_id"] == "a" and receipt["files"][0]["outcome"] == "created"
        assert (await g.verify(keys["uploader"], "a", pid))["files"][0]["matches"]
        assert await g.load(keys["reader"], "a", item.path) == item.content
        assert await g.search(keys["reader"], "a", "gatewayalpha")
        assert not await g.search(keys["reader"], "b", "gatewayalpha")
        assert not (tmp_path / "b" / item.path).exists()
        await g.revert(keys["operator"], "a", pid, commit_id=receipt["commit_id"], reason="exercise rollback")
        assert not (tmp_path / "a" / item.path).exists()
        assert not await g.search(keys["reader"], "a", "gatewayalpha")
    finally:
        await g.close()
