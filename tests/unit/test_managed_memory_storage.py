"""Versioned local memory staging and crash replay using an isolated workspace."""

import json
import subprocess
import sys

import pytest

from reme.components.memory_storage import StorageConflict, WriteScope
from reme.components.memory_storage.local import LocalMemoryStorage


TARGET = "digest/wiki/example.md"
ACTOR = "test-operator"


class OperatorPolicy:
    def authorize(self, actor, action):
        if actor != ACTOR:
            raise PermissionError(action)


def write_input(workspace, path, content):
    target = workspace / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    return target


def submit(storage, *, receipt_action="REFINE", content=b"proposed\r\n"):
    context = storage.begin("run", "unit", "attempt", {}, WriteScope("workspace", "project", "wiki"))
    base = storage.read_view(context, TARGET)
    storage.save(context, TARGET, content, expected_version=base.version, operation="write")
    return storage.submit(context, receipt={"target_path": TARGET, "action": receipt_action}, idempotency_key="unit")


def approve(storage, proposal):
    return storage.decide(
        proposal["id"], proposal_hash=proposal["hash"], decision="approve", actor=ACTOR, reason="reviewed",
    )


def test_bucket_escape_invalidates_attempt(tmp_path):
    old = write_input(tmp_path, "digest/harnmem/original.md", b"historical\r\n")
    storage = LocalMemoryStorage(tmp_path)
    context = storage.begin("run", "unit", "attempt", {}, WriteScope("workspace", "project", "wiki"))
    with pytest.raises(PermissionError, match="outside managed Dream buckets"):
        storage.write_target(context, "digest/harnmem/original.md")
    assert context.invalid
    assert storage.read_view(context, "digest/harnmem/original.md").content == old.read_bytes()
    view = storage.read_view(context, TARGET)
    storage.save(context, TARGET, b"legitimate", expected_version=view.version, operation="write")
    with pytest.raises(ValueError, match="one valid staged digest"):
        storage.submit(context, receipt={"target_path": TARGET, "action": "CREATE"}, idempotency_key="unit")
    assert old.read_bytes() == b"historical\r\n"
    assert not (tmp_path / TARGET).exists()


def test_pending_preserves_production_bytes(tmp_path):
    target = write_input(tmp_path, TARGET, b"old\r\n")
    storage = LocalMemoryStorage(tmp_path, policy=OperatorPolicy())
    proposal = submit(storage)
    assert proposal["status"] == "pending_approval"
    assert proposal["workspace_id"] == "workspace"
    assert proposal["scope"] == "project"
    assert target.read_bytes() == b"old\r\n"
    assert storage.before_image(proposal["id"], TARGET, actor=ACTOR).content == target.read_bytes()
    with pytest.raises(PermissionError):
        storage.commit(proposal["id"], approval_id="fake")
    decision = approve(storage, proposal)
    assert target.read_bytes() == b"old\r\n"
    commit = storage.commit(proposal["id"], approval_id=decision["id"])
    assert target.read_bytes() == b"proposed\r\n"
    assert storage.commit(proposal["id"], approval_id=decision["id"]) == commit


def test_undo_rejects_later_edit(tmp_path):
    target = write_input(tmp_path, TARGET, b"old\n")
    storage = LocalMemoryStorage(tmp_path, policy=OperatorPolicy())
    proposal = submit(storage)
    decision = approve(storage, proposal)
    commit = storage.commit(proposal["id"], approval_id=decision["id"])
    target.write_bytes(b"human change\n")
    with pytest.raises(StorageConflict, match="target version conflict"):
        storage.revert(commit["id"], actor=ACTOR, reason="changed my mind")
    assert target.read_bytes() == b"human change\n"
    assert storage.get_proposal(proposal["id"], actor=ACTOR)["status"] == "revert_conflict"


def test_approve_rejects_stale_target(tmp_path):
    target = write_input(tmp_path, TARGET, b"old\n")
    storage = LocalMemoryStorage(tmp_path, policy=OperatorPolicy())
    proposal = submit(storage)
    approval = approve(storage, proposal)
    target.write_bytes(b"another editor\n")
    with pytest.raises(StorageConflict, match="target version conflict"):
        storage.commit(proposal["id"], approval_id=approval["id"])
    assert target.read_bytes() == b"another editor\n"
    assert storage.recover() == {"recovered": [], "conflicts": []}


def test_undo_created_digest_is_idempotent(tmp_path):
    storage = LocalMemoryStorage(tmp_path, policy=OperatorPolicy())
    proposal = submit(storage, receipt_action="CREATE")
    approval = approve(storage, proposal)
    commit = storage.commit(proposal["id"], approval_id=approval["id"])
    first = storage.revert(commit["id"], actor=ACTOR, reason="withdraw creation")
    assert not (tmp_path / TARGET).exists()
    assert storage.revert(commit["id"], actor=ACTOR, reason="same request") == first
    assert not list((tmp_path / TARGET).parent.glob(".reme-managed-*.tmp"))


def test_single_managed_service_per_workspace(tmp_path):
    first = LocalMemoryStorage(tmp_path)
    second = LocalMemoryStorage(tmp_path)
    first.acquire_service()
    try:
        with pytest.raises(RuntimeError, match="service lock"):
            second.acquire_service()
    finally:
        first.release_service()
    second.acquire_service()
    second.release_service()


@pytest.mark.parametrize("kill_point", ["intent", "replace"])
def test_restart_after_kill_replays_one_commit(tmp_path, kill_point):
    target = write_input(tmp_path, TARGET, b"old\n")
    storage = LocalMemoryStorage(tmp_path, policy=OperatorPolicy())
    proposal = submit(storage)
    decision = approve(storage, proposal)
    # Pause the child with a durable intent, or immediately after replace.
    # The parent performs the actual OS kill before constructing a new adapter.
    code = r"""
import os, sys, time
from reme.components.memory_storage.local import LocalMemoryStorage
workspace, proposal_id, approval_id, point = sys.argv[1:]
storage = LocalMemoryStorage(workspace)
def pause():
    print("ready", flush=True)
    time.sleep(120)
if point == "intent":
    storage._prepare = lambda *args: pause()
else:
    original = os.replace
    def replace(*args):
        original(*args)
        print(json_version(), flush=True)
        pause()
    def json_version():
        import json
        return json.dumps(storage.version("digest/wiki/example.md"))
    os.replace = replace
storage.commit(proposal_id, approval_id=approval_id)
"""
    process = subprocess.Popen(
        [sys.executable, "-B", "-c", code, str(tmp_path), proposal["id"], decision["id"], kill_point],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        if kill_point == "replace":
            prior_version = tuple(json.loads(process.stdout.readline()))
        else:
            prior_version = None
        assert process.stdout.readline().strip() == "ready"
    finally:
        process.kill()
        process.communicate(timeout=10)
    if kill_point == "intent":
        assert target.read_bytes() == b"old\n"

    restarted = LocalMemoryStorage(tmp_path, policy=OperatorPolicy())
    report = restarted.recover()
    assert len(report["recovered"]) == 1
    receipt = report["recovered"][0]
    published = restarted.version(TARGET)
    if prior_version is not None:
        assert published == prior_version
    assert published == tuple(receipt["version"])
    assert target.read_bytes() == b"proposed\r\n"
    assert restarted.recover() == {"recovered": [], "conflicts": []}
    assert restarted.commit(proposal["id"], approval_id=decision["id"]) == receipt
    assert restarted.version(TARGET) == published
