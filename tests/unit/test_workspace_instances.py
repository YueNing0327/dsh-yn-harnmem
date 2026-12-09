"""Real, offline embedded workspace lifecycle; no listener, external model or live data."""

import asyncio
import os
import subprocess
from pathlib import Path

import pytest

from reme.components.memory_storage.local import LocalMemoryStorage
from reme.core.workspace_instances import WorkspaceContext, WorkspaceDefinition, WorkspaceRegistry

READ, WRITE, IMPORT = "memory:read", "memory:write", "memory:import"


def context(name):
    return WorkspaceContext(name, "fixture-actor", frozenset({READ, WRITE, IMPORT}))


def definition(root, name="A"):
    return WorkspaceDefinition(name, root / name)


def registry(*definitions, **kwargs):
    return WorkspaceRegistry(definitions, recover=kwargs.pop("recover", lambda _: None), **kwargs)


@pytest.mark.asyncio
async def test_native_digest_bm25_separation_reload(tmp_path):
    a, b = definition(tmp_path), definition(tmp_path, "B")
    archive = WorkspaceDefinition("legacy-shared", tmp_path / "archive", "shared")
    reg = registry(a, b, archive)
    assert not a.root.exists() and not b.root.exists() and not archive.root.exists()
    # Same logical name, different bytes. Include a real imported digest path.
    path = "digest/harnmem/project/source.md"
    try:
        for d, word in ((a, "quartzneedle"), (b, "zirconneedle")):
            async with reg.lease(context(d.workspace_id), IMPORT) as inst:
                target = d.root / path
                target.parent.mkdir(parents=True)
                target.write_bytes(f"# Document\n{word}\n".encode())
                await inst.refresh()
        for d, word, other in ((a, "quartzneedle", "zirconneedle"), (b, "zirconneedle", "quartzneedle")):
            async with reg.lease(context(d.workspace_id), READ) as inst:
                assert inst.definition == d
                hit, = await inst.search(word)
                assert hit["path"] == path and word in hit["text"] and hit["scores"]["keyword"] > 0
                assert await inst.search(other) == []
                assert word.encode() in await inst.load(path)
                assert inst._state.app.context.service is None
                assert set(inst._state.app.context.jobs) == {"update", "search"}
                assert inst._state.app.context.components["file_store"]["default"]._embedding_backfill_task is None
                with pytest.raises(PermissionError):
                    await inst.save("digest/normal.md", b"forgery")
        async with reg.lease(context("A"), WRITE) as inst:
            await inst.save("digest/common.md", b"nativewriteup")
        async with reg.lease(context("B"), READ) as inst:
            assert await inst.search("nativewriteup") == []
            with pytest.raises(FileNotFoundError):
                await inst.load("digest/common.md")
        async with reg.lease(context("legacy-shared"), WRITE) as inst:
            with pytest.raises(PermissionError):
                await inst.save("digest/normal.md", b"disallowed")
        assert list((a.root / "metadata").rglob("bm25_*.pkl"))
        await reg.unload("A")
        # Offline replacement retaining original timestamp and byte count.
        target = a.root / path
        prior = target.stat()
        target.write_bytes(target.read_bytes().replace(b"quartzneedle", b"berylxneedle"))
        os.utime(target, ns=(prior.st_atime_ns, prior.st_mtime_ns))
        async with reg.lease(context("A"), READ) as inst:
            assert await inst.search("quartzneedle") == []
            assert (await inst.search("berylxneedle"))[0]["path"] == path
            assert (await inst.search("nativewriteup"))[0]["path"] == "digest/common.md"
    finally:
        await reg.close()


@pytest.mark.asyncio
async def test_writer_lock_and_recovery_order(tmp_path):
    d = definition(tmp_path)
    calls = []

    def recover(_):
        assert not (d.root / "metadata/workspace-index").exists()
        phase1 = LocalMemoryStorage(d.root)
        with pytest.raises(RuntimeError, match="service lock"):
            phase1.acquire_service()
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("recovery failed")

    first, second = registry(d, recover=recover), registry(d)
    try:
        with pytest.raises(RuntimeError, match="recovery failed"):
            async with first.lease(context("A"), READ):
                pytest.fail("recovery failure must not yield a lease")
        assert not (d.root / "metadata/workspace-index").exists()
        async with first.lease(context("A"), READ):
            pass
        with pytest.raises(RuntimeError, match="service lock"):
            async with second.lease(context("A"), READ):
                pytest.fail("second writer")
        await first.unload("A")
        async with second.lease(context("A"), READ):
            assert calls == [1, 1]
    finally:
        await first.close()
        await second.close()
    changed = registry(WorkspaceDefinition("wrong", d.root))
    try:
        with pytest.raises(PermissionError, match="another workspace"):
            async with changed.lease(context("wrong"), READ):
                pytest.fail("owner changed")
    finally:
        await changed.close()


@pytest.mark.asyncio
async def test_publish_fence_and_lease_invalidation(tmp_path):
    a, b = definition(tmp_path), definition(tmp_path, "B")
    reg = registry(a, b)
    waiting = asyncio.Event()

    async def reader():
        waiting.set()
        async with reg.lease(context("A"), READ) as inst:
            return await inst.search("fencedpublish")

    try:
        async with reg.lease(context("A"), IMPORT) as publish:
            (a.root / "digest/data.md").write_bytes(b"fencedpublish")
            task = asyncio.create_task(reader())
            await waiting.wait()
            async with reg.lease(context("B"), READ) as other:
                assert not task.done() and not await other.search("fencedpublish")
            await publish.refresh()
            assert list(publish.iter_documents()) == [("digest/data.md", b"fencedpublish")]
            assert not task.done()
            with pytest.raises(PermissionError):
                await asyncio.create_task(publish.refresh())
        assert (await task)[0]["path"] == "digest/data.md"
        with pytest.raises(PermissionError):
            await publish.refresh()
    finally:
        await reg.close()


@pytest.mark.asyncio
async def test_refresh_rollback_and_quarantine(tmp_path, monkeypatch):
    d = definition(tmp_path)
    reg = registry(d)
    try:
        async with reg.lease(context("A"), WRITE) as inst:
            await inst.save("digest/a.md", b"beforeword")
        async with reg.lease(context("A"), IMPORT) as inst:
            path = d.root / "digest/a.md"
            path.write_bytes(b"afterword")
            with monkeypatch.context() as m:
                async def fail(*args, **kwargs):
                    raise RuntimeError("broken index")

                m.setattr(inst._state.app, "run_job", fail)
                with pytest.raises(RuntimeError, match="broken index"):
                    await inst.refresh()
                assert inst._state.dirty
            path.write_bytes(b"beforeword")
            await inst.refresh()
        async with reg.lease(context("A"), READ) as inst:
            assert await inst.search("afterword") == [] and await inst.search("beforeword")
        async with reg.lease(context("A"), IMPORT) as inst:
            inst.quarantine()
            with pytest.raises(RuntimeError, match="not ready"):
                await inst.refresh()
        with pytest.raises(RuntimeError, match="not ready"):
            async with reg.lease(context("A"), READ):
                pytest.fail("quarantined workspace")
        await reg.unload("A")
        async with reg.lease(context("A"), READ) as inst:
            assert await inst.load("digest/a.md") == b"beforeword"
    finally:
        await reg.close()


@pytest.mark.asyncio
async def test_unmarked_nonempty_root_never_adopted(tmp_path):
    d = definition(tmp_path)
    (d.root / "digest").mkdir(parents=True)
    (d.root / "digest/foreign.md").write_bytes(b"other workspace")
    reg = registry(d)
    try:
        with pytest.raises(PermissionError, match="cannot adopt"):
            async with reg.lease(context("A"), READ):
                pytest.fail("foreign root")
        assert not (d.root / "metadata").exists()
        assert (d.root / "digest/foreign.md").read_bytes() == b"other workspace"
    finally:
        await reg.close()


@pytest.mark.asyncio
async def test_nested_second_registry_and_exact_legacy_self_id(tmp_path):
    d = WorkspaceDefinition("A", tmp_path / "A", legacy_workspace_ids=frozenset({"A"}))
    parent = registry(d)
    child = registry(WorkspaceDefinition("B", d.root / "nested"))
    try:
        async with parent.lease(context("A"), READ):
            with pytest.raises(PermissionError, match="nested"):
                async with child.lease(context("B"), READ):
                    pytest.fail("nested root claimed")
        assert not (d.root / "nested").exists()
    finally:
        await parent.close()
        await child.close()


@pytest.mark.asyncio
async def test_capabilities_capacity_and_unload(tmp_path):
    a, b = definition(tmp_path), definition(tmp_path, "B")
    reg = registry(a, b, max_resident=1)
    try:
        with pytest.raises(PermissionError):
            async with reg.lease(WorkspaceContext("A", "actor", frozenset()), WRITE):
                pytest.fail("unauthorized")
        assert not a.root.exists()
        with pytest.raises(KeyError):
            async with reg.lease(context("X"), READ):
                pytest.fail("unknown workspace")
        async with reg.lease(context("A"), READ):
            with pytest.raises(RuntimeError, match="workspace_capacity"):
                async with reg.lease(context("B"), READ):
                    pytest.fail("capacity violated")
        async with reg.lease(context("B"), READ):
            assert set(reg._resident) == {"B"}  # healthy idle A was evicted
        await reg.unload("B")
        assert not reg._resident
    finally:
        await reg.close()
    with pytest.raises(RuntimeError, match="closed"):
        async with reg.lease(context("A"), READ):
            pytest.fail("closed registry")


@pytest.mark.parametrize("path", ["digest/harnmem/x.md", "digest/HARNMEM/x.md", "digest/../escape.md",
                                  "digest/a.md:stream.md", "digest/CON.md", "digest/dup./foo.md",
                                  "digest/../metadata/x.md", "digest/./x.md", "/absolute.md", "metadata/data.md",
                                  "digest/a\\b.md", "digest/e\u0301.md"])
@pytest.mark.asyncio
async def test_ordinary_write_paths(tmp_path, path):
    reg = registry(definition(tmp_path))
    try:
        async with reg.lease(context("A"), WRITE) as inst:
            with pytest.raises((ValueError, PermissionError)):
                await inst.save(path, b"not permitted")
            assert not hasattr(inst, "delete") and not hasattr(inst, "move") and not hasattr(inst, "run_job")
    finally:
        await reg.close()


def test_invalid_definitions(tmp_path):
    a = definition(tmp_path)
    for other in (WorkspaceDefinition("B", a.root), WorkspaceDefinition("B", a.root / "nested"),
                  WorkspaceDefinition("a", tmp_path / "elsewhere"), WorkspaceDefinition("B", tmp_path / "a"),
                  WorkspaceDefinition("B", tmp_path / "elsewhere", legacy_workspace_ids=frozenset({"a"}))):
        with pytest.raises(ValueError):
            registry(a, other)
    for d in (WorkspaceDefinition("../bad", tmp_path / "r"), WorkspaceDefinition("id", Path("rel")),
              WorkspaceDefinition("id", tmp_path / "a/../b"), WorkspaceDefinition("id", tmp_path / "r", "shared")):
        with pytest.raises(ValueError):
            registry(d)


def link_dir(link: Path, dest: Path, junction=False):
    if junction:
        if os.name != "nt":
            pytest.skip("junction is Windows-specific")
        subprocess.run(["cmd.exe", "/c", "mklink", "/J", str(link), str(dest)], check=True, capture_output=True)
    else:
        try:
            link.symlink_to(dest, target_is_directory=True)
        except OSError as exc:
            pytest.skip(f"directory symlink not permitted by host: {exc}")


@pytest.mark.parametrize("junction", [False, True], ids=["symlink", "junction"])
@pytest.mark.asyncio
async def test_reject_root_and_source_links(tmp_path, junction):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.md").write_bytes(b"outsideneedle")
    alias = tmp_path / "alias"
    link_dir(alias, outside, junction)
    with pytest.raises((ValueError, PermissionError)):
        registry(WorkspaceDefinition("A", alias / "child"))
    d = definition(tmp_path)
    reg = registry(d)
    try:
        async with reg.lease(context("A"), READ):
            pass
        await reg.unload("A")
        link_dir(d.root / "digest" / "alias", outside, junction)
        with pytest.raises(PermissionError, match="unsafe linked"):
            async with reg.lease(context("A"), READ):
                pytest.fail("linked cross-root content")
    finally:
        await reg.close()


@pytest.mark.asyncio
async def test_hardlink_and_case_alias_fail_closed(tmp_path):
    d = definition(tmp_path)
    reg = registry(d)
    try:
        async with reg.lease(context("A"), WRITE) as inst:
            await inst.save("digest/Upper.md", b"ok")
            with pytest.raises(PermissionError):
                await inst.save("digest/upper.md", b"overwritten")
        target = tmp_path / "outside.md"
        target.write_bytes(b"private bytes")
        os.link(target, d.root / "digest/hard.md")
        async with reg.lease(context("A"), READ) as inst:
            with pytest.raises(PermissionError):
                await inst.load("digest/hard.md")
        async with reg.lease(context("A"), IMPORT) as inst:
            with pytest.raises(PermissionError):
                await inst.refresh()
        with pytest.raises(RuntimeError, match="not ready"):
            async with reg.lease(context("A"), READ):
                pytest.fail("failed refresh admitted readers")
        assert target.read_bytes() == b"private bytes"
    finally:
        await reg.close()
