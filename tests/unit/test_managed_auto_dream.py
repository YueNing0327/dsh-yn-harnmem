"""Exercise the actual configured Dream and file tool Jobs in managed mode."""

import json

import frontmatter
import pytest

from reme.components.memory_storage.local import LocalMemoryStorage
from reme.components.job import BaseJob
from reme.config import resolve_app_config
from reme.core.context import ApplicationContext
from reme.enumeration import ComponentEnum
from reme.components.tag_index import LocalTagIndex

from .test_auto_dream import _Catalog, _FileStore, _ReplyAgent, _touch
from .test_managed_memory_storage import ACTOR, OperatorPolicy, approve


@pytest.mark.asyncio
@pytest.mark.parametrize("job_name", ["auto_dream", "dream_cron"])
@pytest.mark.parametrize("invalid_write", [False, True])
async def test_managed_dream_uses_real_tool_jobs(tmp_path, monkeypatch, job_name, invalid_write):
    source, target = "daily/2026-09-11/source.md", "digest/wiki/result.md"
    history = "digest/harnmem/original.md"
    _touch(tmp_path / source, "Evidence")
    _touch(tmp_path / history, "Historical data")
    original = (tmp_path / history).read_bytes()
    app = ApplicationContext(workspace_dir=str(tmp_path), managed_memory_writes=True)
    app.memory_storage = LocalMemoryStorage(tmp_path, policy=OperatorPolicy())
    store, catalog = _FileStore(tmp_path), _Catalog()
    store.tag_index = LocalTagIndex()
    app.components[ComponentEnum.FILE_STORE] = {store.name: store}
    jobs = resolve_app_config(config="default", log_config=False)["jobs"]
    tool_names = ("write", "edit", "read", "frontmatter_update", "frontmatter_read")
    for name in (*tool_names, job_name):
        app.jobs[name] = BaseJob(name=name, steps=jobs[name]["steps"], app_context=app)
        await app.jobs[name].start()

    counts = {"extraction": 0, "integration": 0, "tagging": 0}

    async def reply(_message, *, job_tools, **options):
        assert options["builtin_tools"] == []
        assert options["sandbox"] == "read-only"
        injected = options.get("injected_job_kwargs", {})

        async def call(name, **kwargs):
            return await app.jobs[name](**{**injected, "file_store": store, **kwargs})

        if job_tools == ["read"]:
            counts["extraction"] += 1
            result = {"units": [{"name": "result", "bucket": "wiki", "summary": "Evidence", "paths": [source]}]}
        elif "list_tags" in job_tools:
            counts["tagging"] += 1
            tags = await call("frontmatter_update", path=target, metadata={"memory_tags": ["ReMe", "reme"]})
            assert tags.success
            read = await call("frontmatter_read", path=target)
            assert read.metadata["frontmatter"]["memory_tags"] == ["ReMe", "reme"]
            result = {"tags": True}
        else:
            counts["integration"] += 1
            if invalid_write:
                for name, payload in (
                    ("write", {"content": "overwrite"}),
                    ("edit", {"old": "Historical", "new": "overwrite"}),
                    ("frontmatter_update", {"metadata": {"tags": ["overwrite"]}}),
                ):
                    assert not (await call(name, path=history, **payload)).success
            assert (await call("write", path=target, content="Evidence")).success
            assert (await call("edit", path=target, old="Evidence", new="Edited evidence")).success
            assert "Edited evidence" in (await call("read", path=target)).answer
            result = {"action": "CREATE", "target_path": target}
        return {"status": "completed", "result": json.dumps(result)}

    agent = _ReplyAgent()
    monkeypatch.setattr(agent, "reply", reply)
    monkeypatch.setattr("reme.steps.evolve.dream.extract.llm_available", lambda _step: True)
    monkeypatch.setattr("reme.steps.evolve.dream.integrate.llm_available", lambda _step: True)

    async def run():
        return await app.jobs[job_name](
            date="2026-09-11", scan_days=1, agent_wrapper=agent, file_store=store, file_catalog=catalog,
        )

    try:
        response = await run()
        assert (tmp_path / history).read_bytes() == original
        assert not (tmp_path / target).exists()
        assert not catalog.upserts
        if invalid_write:
            assert not response.success
            assert counts == {"extraction": 1, "integration": 2, "tagging": 0}
            assert not app.memory_storage.list_proposals(actor=ACTOR)
            return
        assert response.success and response.metadata["status"] == "pending_approval"
        [proposal_id] = response.metadata["proposal_ids"]
        assert (await run()).metadata["proposal_ids"] == [proposal_id]
        assert counts == {"extraction": 1, "integration": 1, "tagging": 1}

        record = app.memory_storage.get_proposal(proposal_id, actor=ACTOR)
        approval = approve(app.memory_storage, record)
        app.memory_storage.commit(proposal_id, approval_id=approval["id"])
        post = frontmatter.loads((tmp_path / target).read_text(encoding="utf-8"))
        assert post.metadata["memory_tags"] == ["ReMe"]
        assert post.content == "Edited evidence"
        assert (await run()).success
        assert any(node.path == source for node in catalog.upserts)
        assert counts == {"extraction": 1, "integration": 1, "tagging": 1}
    finally:
        for job in app.jobs.values():
            await job.close()
