"""Offline tests of the reviewed HARNMEM migration boundary (no real roots or credentials)."""

import asyncio
import hashlib
import json
import sys
from types import SimpleNamespace

import pytest
import yaml

from scripts import migrate_harnmem as mig
from scripts import smoke_harnmem_migration as smoke


ID = "mem_" + "0" * 20
LEGACY = "p-abc"
SHARED = SimpleNamespace(workspace_id="legacy-shared", kind="shared", legacy_workspace_ids=())
PRIVATE = SimpleNamespace(workspace_id="local-one", kind="workspace", legacy_workspace_ids=(LEGACY,))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fixture(tmp_path, scope="shared", meta_update=None):
    root = tmp_path / "old"
    root.mkdir(exist_ok=True)
    legacy = None if scope == "shared" else LEGACY
    prefix = {"shared": "shared", "project": f"ws/{LEGACY}/memories/projects/{LEGACY}",
              "workspace_user": f"ws/{LEGACY}/memories/user"}[scope]
    relative = f"{prefix}/{ID}.md"
    body = "\n你好\nline two\n"
    meta = {"id": ID, "schema": 1, "status": "active", "sensitive": False,
            "scope": "project" if scope == "project" else "user", "title": "标题", "description": "desc"}
    if scope == "project":
        meta["project"] = LEGACY
    meta.update(meta_update or {})
    original_header = yaml.safe_dump(meta, allow_unicode=True, sort_keys=False)
    raw = ("\ufeff---\n" + original_header + "---\n" + body).replace("\n", "\r\n").encode()
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(raw)
    (root / "projects.json").write_text(json.dumps({"projects": {"registered": {"id": LEGACY}}}), encoding="utf-8")
    # Golden legacy header layout, including insertion order, implicit YAML null and trailing LF.
    expected = (f"---\nname: 标题\ndescription: desc\ntags: []\nmigration_source: harnmem\nharnmem_id: {ID}\n"
                f"harnmem_scope: {scope}\nharnmem_workspace_id: {legacy or 'null'}\nharnmem_source_path: {relative}\n"
                f"harnmem_body_sha256: {sha(body.encode())}\nharnmem:\n" +
                "".join("  " + line for line in original_header.splitlines(keepends=True)) + "---\n" + body).encode()
    row = {"source_id": ID, "target_scope": scope, "target_workspace_id": legacy, "source_path": relative,
           "target_path": "../../not-authoritative", "source_file_sha256": sha(raw), "body_sha256": sha(body.encode()),
           "document_sha256": sha(expected), "document_bytes": len(expected), "outcome": "would_write"}
    return row, expected


def batch(tmp_path, row, workspace=SHARED):
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"mode": "dry_run_only", "source": "nonexistent", "destination": "nonexistent",
                                    "entries": [row]}), encoding="utf-8")
    return mig.load_batch(manifest, tmp_path / "old", [ID], workspace, now_ms=10)


@pytest.mark.parametrize(("scope", "ws"), [("shared", SHARED), ("project", PRIVATE), ("workspace_user", PRIVATE)])
def test_mapping_and_golden_utf8_document(tmp_path, scope, ws):
    row, expected = fixture(tmp_path, scope)
    [note] = batch(tmp_path, row, ws)
    assert (note.path, note.content, note.source_sha256) == (f"digest/harnmem/{scope}/{ID}.md", expected,
                                                          row["source_file_sha256"])


@pytest.mark.parametrize(("field", "value"), [("source_file_sha256", "0" * 64), ("body_sha256", "0" * 64),
                                              ("document_sha256", "0" * 64), ("document_bytes", 42),
                                              ("outcome", "archived"), ("target_scope", "workspace_user"),
                                              ("source_path", "../outside"), ("source_path", f"shared\\{ID}.md"),
                                              ("source_path", f"/shared/{ID}.md"), ("source_path", f"shared/./{ID}.md")])
def test_rejects_manifest_drift(tmp_path, field, value):
    row, _ = fixture(tmp_path)
    with pytest.raises(mig.BatchError):
        batch(tmp_path, {**row, field: value})


@pytest.mark.parametrize("updates", [{"id": "mem_" + "1" * 20}, {"scope": "project"}, {"status": "superseded"},
                                     {"sensitive": True}, {"sensitive": None}, {"valid_to": 10}, {"valid_from": 11},
                                     {"schema": True}, {"observed_at": False}, {"title": ""}, {"project": "wrong"}])
def test_rechecks_current_eligibility_even_with_valid_hashes(tmp_path, updates):
    row, _ = fixture(tmp_path, meta_update=updates)
    with pytest.raises(mig.BatchError):
        batch(tmp_path, row)


@pytest.mark.parametrize(("scope", "ws"), [("shared", PRIVATE), ("project", SHARED),
                                            ("shared", SimpleNamespace(kind="shared", workspace_id="another")),
                                            ("workspace_user", SimpleNamespace(kind="workspace", legacy_workspace_ids=()))])
def test_rejects_unmapped_workspace(tmp_path, scope, ws):
    row, _ = fixture(tmp_path, scope)
    with pytest.raises(mig.BatchError):
        batch(tmp_path, row, ws)


def test_registry_membership_checked(tmp_path):
    row, _ = fixture(tmp_path, "project")
    (tmp_path / "old/projects.json").write_text('{"projects": {}}', encoding="utf-8")
    with pytest.raises(mig.BatchError, match="catalog"):
        batch(tmp_path, row, PRIVATE)


def test_rejects_link_in_source(tmp_path):
    row, _ = fixture(tmp_path)
    note = tmp_path / "old" / row["source_path"]
    moved = tmp_path / "same-bytes-elsewhere.md"
    note.rename(moved)
    try:
        note.symlink_to(moved)
    except OSError:
        pytest.skip("symlink creation not permitted")
    with pytest.raises(mig.BatchError, match="linked"):
        batch(tmp_path, row)


def test_exact_selection_and_limit_no_silent_truncation():
    ids = [f"mem_{n:020d}" for n in range(21)]
    rows = [{"source_id": i, "outcome": "would_write"} for i in ids]
    manifest = {"mode": "dry_run_only", "entries": rows}
    assert mig.selected_entries(manifest, ids[:20]) == rows[:20]
    assert mig.selected_entries(manifest, [ids[-1]]) == rows[-1:]
    for invalid in ([], ids, [ID, ID], ["bad"], ["mem_" + "9" * 20]):
        with pytest.raises(mig.BatchError):
            mig.selected_entries(manifest, invalid)
    with pytest.raises(mig.BatchError):
        mig.selected_entries({**manifest, "entries": rows + [rows[0]]}, [ID])


def test_explicit_review_flags_and_no_source_defaults():
    parser = mig.parser()
    base = ["--policy", "p", "--token-file", "t", "--workspace", "w"]
    with pytest.raises(SystemExit):
        parser.parse_args(["preview", *base, "--manifest", "m", "--id", ID])
    with pytest.raises(SystemExit):
        parser.parse_args(["prepare", *base, "--backup", "src", "--id", ID, "--manifest", "m", "--idempotency-key", "k"])
    with pytest.raises(SystemExit):
        parser.parse_args(["approve-commit", *base, "--import-id", "i", "--reason", "r"])
    with pytest.raises(mig.BatchError):
        smoke.choose({"entries": []}, LEGACY)


def test_hash_review_handoff_and_gateway_close(tmp_path, monkeypatch):
    row, _ = fixture(tmp_path)
    batch(tmp_path, row)  # write the synthetic manifest
    token_file = tmp_path / "dummy-token"
    token_file.write_text("unit-test-placeholder", encoding="utf-8")
    reviewed = "a" * 64
    proposal = "b" * 64
    calls = []

    class FakeGateway:
        workspaces = [SHARED]

        @classmethod
        def from_file(cls, path):
            return cls()

        async def close(self):
            calls.append("close")

        async def prepare(self, token, ws, items, *, idempotency_key, manifest_sha256):
            assert manifest_sha256 == reviewed and ws == SHARED.workspace_id
            calls.append("prepare")
            return {"import_id": "i", "proposal_hash": proposal}

        async def approve(self, token, ws, import_id, *, proposal_hash, reason):
            calls.append("approve")
            if proposal_hash != proposal:
                raise PermissionError("wrong proposal")
            return {"approval_id": "ap"}

        async def commit(self, token, ws, import_id, *, approval_id):
            assert approval_id == "ap" and import_id == "i"
            calls.append("commit")
            return {"commit_id": "c"}

    monkeypatch.setitem(sys.modules, "reme.core.workspace_gateway", SimpleNamespace(
        WorkspaceGateway=FakeGateway, scoped_manifest_sha256=lambda ws, items: reviewed,
    ))
    monkeypatch.setitem(sys.modules, "reme.core.workspace_imports", SimpleNamespace(ImportItem=SimpleNamespace))
    base = ["--token-file", str(token_file), "--policy", "test-policy", "--workspace", SHARED.workspace_id]
    selection = ["--manifest", str(tmp_path / "manifest.json"), "--backup", str(tmp_path / "old"), "--id", ID,
                 "--idempotency-key", "batch-key"]

    def invoke(action, *opts):
        return asyncio.run(mig.execute(mig.parser().parse_args([action, *base, *opts])))

    with pytest.raises(mig.BatchError, match="manifest hash"):
        invoke("prepare", *selection, "--manifest-sha256", "0" * 64)
    assert calls == ["close"]
    receipt = invoke("prepare", *selection, "--manifest-sha256", reviewed)
    assert receipt["proposal_hash"] == proposal and calls[-2:] == ["prepare", "close"]
    approve = ["--import-id", "i", "--reason", "reviewed"]
    with pytest.raises(PermissionError):
        invoke("approve-commit", *approve, "--proposal-hash", reviewed)
    assert "commit" not in calls
    assert invoke("approve-commit", *approve, "--proposal-hash", proposal)["commit_id"] == "c"
    assert calls[-3:] == ["approve", "commit", "close"]
