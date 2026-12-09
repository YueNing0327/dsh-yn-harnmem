"""Failure and recovery coverage for controlled workspace imports."""

from __future__ import annotations

import asyncio
import hashlib
import os
from pathlib import Path

import pytest
import yaml

from reme.core.workspace_imports import (
    FatalImportError,
    ImportConflictError,
    ImportItem,
    ImportJournal,
    manifest_sha256,
    provenance,
)


SCOPE = "project"
LEGACY = "workspace-a"
IDENTIFIER = "mem_01ARZ3NDEKTSV4RRFFQ6"
SOURCE = f"ws/{LEGACY}/memories/projects/{LEGACY}/{IDENTIFIER}.md"
BODY = "# imported note\n\nA stable body.\n"


def item(*, body: str = BODY, scope: str = SCOPE, legacy: str | None = LEGACY, source: str = SOURCE, identifier: str = IDENTIFIER):
    selected_id = identifier
    source = (f"shared/{selected_id}.md" if scope == "shared" else
              f"ws/{legacy}/memories/projects/{legacy}/{selected_id}.md" if scope == "project" else
              f"ws/{legacy}/memories/user/{selected_id}.md")
    body_sha = hashlib.sha256(body.encode()).hexdigest()
    metadata = {
        "name": "Example",
        "migration_source": "harnmem",
        "harnmem_id": selected_id,
        "harnmem_scope": scope,
        "harnmem_workspace_id": legacy,
        "harnmem_source_path": source,
        "harnmem_body_sha256": body_sha,
    }
    text = "---\n" + yaml.safe_dump(metadata, sort_keys=False, allow_unicode=True) + "---\n" + body
    dest_scope = "project" if scope == "project" else scope
    path = f"digest/harnmem/{dest_scope}/{selected_id}.md"
    content = text.encode("utf-8")
    return ImportItem(path, content, hashlib.sha256((SOURCE + body).encode()).hexdigest())


def make_journal(root: Path, contents=None):
    journal = ImportJournal(root)
    values = tuple(contents or (item(),))
    prepared = journal.prepare(values, idempotency_key="batch-1", manifest_sha256=manifest_sha256(values), actor="operator")
    approved = journal.approve(prepared["import_id"], proposal_hash=prepared["proposal_hash"], actor="admin", reason="approved")
    return journal, values, prepared, approved


def test_provenance_enforces_canonical_source_and_normalized_text():
    valid = item()
    assert provenance(valid) == ("project", LEGACY)
    with pytest.raises(ValueError):
        provenance(ImportItem(valid.path.replace("project/", "project/../", 1), valid.content, valid.source_sha256))
    with pytest.raises(ValueError):
        provenance(ImportItem(valid.path, valid.content.replace(b"\n", b"\r\n"), valid.source_sha256))
    with pytest.raises(ValueError):
        provenance(ImportItem(valid.path, valid.content.replace(b"stable body", b"changed body"), valid.source_sha256))


def test_preview_prepare_and_idempotency_are_sealed(tmp_path):
    journal, values, prepared, approved = make_journal(tmp_path)
    preview = journal.preview(values)
    assert preview["state"] == "preview"
    assert preview["items"][0]["planned_status"] == "created"
    repeated = journal.prepare(values, idempotency_key="batch-1", manifest_sha256=manifest_sha256(values), actor="other")
    assert repeated["import_id"] == prepared["import_id"]
    assert repeated["state"] == "approved"
    assert journal.approve(prepared["import_id"], proposal_hash=prepared["proposal_hash"], actor="admin2", reason="retry") == approved
    with pytest.raises(ImportConflictError):
        journal.prepare((item(body="other\n"),), idempotency_key="batch-1", manifest_sha256=manifest_sha256((item(body="other\n"),)), actor="operator")


def test_commit_verify_revert_and_restart(tmp_path):
    journal, values, prepared, approved = make_journal(tmp_path)
    refreshes = []

    async def refresh():
        path = tmp_path / values[0].path
        refreshes.append(path.exists())
        if path.exists():
            assert path.stat().st_nlink == 1
        return len(refreshes)

    receipt = asyncio.run(journal.commit(prepared["import_id"], approval_id=approved["approval_id"], actor="operator", refresh=refresh))
    assert receipt["state"] == "committed"
    assert receipt["files"][0]["outcome"] == "created"
    assert journal.verify(prepared["import_id"])["files"][0]["matches"] is True
    assert len(refreshes) == 1
    recovered = ImportJournal(tmp_path)
    recovered.recover()
    assert recovered.get(prepared["import_id"])["state"] == "committed"
    reverted = asyncio.run(recovered.revert(prepared["import_id"], commit_id=receipt["commit_id"], actor="admin", reason="undo", refresh=refresh))
    assert reverted["state"] == "reverted"
    assert not (tmp_path / values[0].path).exists()
    assert len(refreshes) == 2
    replay = recovered.prepare(values, idempotency_key="batch-1", manifest_sha256=manifest_sha256(values), actor="operator")
    assert replay["state"] == "reverted"
    assert replay["revert_receipt"]["revert_id"] == reverted["revert_id"]
    fresh = recovered.prepare(values, idempotency_key="batch-2", manifest_sha256=manifest_sha256(values), actor="operator")
    assert fresh["items"][0]["planned_status"] == "created"
    assert (tmp_path / values[0].path).exists() is False


def test_commit_failure_rolls_back_and_restart_keeps_preexisting(tmp_path):
    existing = item()
    path = tmp_path / existing.path
    path.parent.mkdir(parents=True)
    path.write_bytes(existing.content)
    before = path.stat()
    journal, values, prepared, approved = make_journal(tmp_path, (existing, item(body="# second\n", identifier="mem_01ARZ3NDEKTSV4RRFFQJ")))

    refresh_attempts = 0

    async def broken_refresh():
        nonlocal refresh_attempts
        refresh_attempts += 1
        if refresh_attempts == 1:
            raise RuntimeError("index failure")
        return 2

    with pytest.raises(RuntimeError, match="index failure"):
        asyncio.run(journal.commit(prepared["import_id"], approval_id=approved["approval_id"], actor="operator", refresh=broken_refresh))
    assert path.read_bytes() == existing.content
    assert path.stat().st_ino == before.st_ino
    second_path = tmp_path / values[1].path
    assert not second_path.exists()
    assert journal.get(prepared["import_id"])["state"] == "rolled_back"
    journal.recover()
    assert path.read_bytes() == existing.content
    assert not second_path.exists()


def test_recover_unfinished_publish_removes_only_logged_file(tmp_path):
    journal, values, prepared, approved = make_journal(tmp_path)
    record = journal._required(prepared["import_id"])
    record["state"] = "publishing"
    record["commit_id"] = "interrupted"
    journal._write(record)
    journal._commit_file(record, 0, record["items"][0], values[0])
    assert (tmp_path / values[0].path).exists()

    restarted = ImportJournal(tmp_path)
    restarted.recover()
    assert restarted.get(prepared["import_id"])["state"] == "rolled_back"
    assert not (tmp_path / values[0].path).exists()


def test_cancel_during_refresh_finishes_rollback(tmp_path):
    journal, values, prepared, approved = make_journal(tmp_path)

    attempts = 0

    async def cancelled_refresh():
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise asyncio.CancelledError()
        return 2

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(journal.commit(prepared["import_id"], approval_id=approved["approval_id"], actor="operator", refresh=cancelled_refresh))
    assert journal.get(prepared["import_id"])["state"] == "rolled_back"
    assert not (tmp_path / values[0].path).exists()


def test_conflict_and_symlink_target_are_never_owned(tmp_path):
    candidate = item()
    path = tmp_path / candidate.path
    path.parent.mkdir(parents=True)
    path.write_bytes(b"different")
    journal = ImportJournal(tmp_path)
    with pytest.raises(ImportConflictError):
        journal.preview((candidate,))
    path.unlink()
    victim = tmp_path / "victim.md"
    victim.write_bytes(candidate.content)
    try:
        path.symlink_to(victim)
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation unavailable")
    with pytest.raises((ImportConflictError, FatalImportError)):
        journal.preview((candidate,))
    assert victim.read_bytes() == candidate.content


def test_stage_hardlink_crash_is_detached_before_refresh(tmp_path):
    journal, values, prepared, approved = make_journal(tmp_path)
    record = journal._required(prepared["import_id"])
    record["state"] = "publishing"
    record["commit_id"] = "interrupted"
    journal._write(record)
    target = journal._path(values[0].path, create=True)
    stage = journal._slot(record, 0, "publish")
    stage_file = journal._stage(stage, values[0].content)
    record["items"][0].update(stage_version=stage_file.version, step="installing")
    journal._write(record)
    os.link(stage, target)
    restarted = ImportJournal(tmp_path)
    restarted.recover()
    assert not target.exists()
    assert not stage.exists()


def test_revert_refuses_a_changed_file_before_mutation(tmp_path):
    journal, values, prepared, approved = make_journal(tmp_path)

    async def refresh():
        return 1

    receipt = asyncio.run(journal.commit(prepared["import_id"], approval_id=approved["approval_id"], actor="operator", refresh=refresh))
    target = tmp_path / values[0].path
    target.write_bytes(values[0].content + b"externally changed")
    with pytest.raises(ImportConflictError):
        asyncio.run(journal.revert(prepared["import_id"], commit_id=receipt["commit_id"], actor="admin", reason="undo", refresh=refresh))
    assert target.exists()
