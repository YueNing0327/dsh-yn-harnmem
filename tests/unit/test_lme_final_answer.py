"""Exercise LME through AgentScope's actual ReAct loop and both ReMe reply modes."""

import asyncio
from datetime import datetime
from importlib import import_module
from pathlib import Path
from types import SimpleNamespace

import pytest
from agentscope.message import ThinkingBlock
from agentscope.model import ChatResponse, ChatUsage, DeepSeekChatModel, OpenAIChatModel
from openai.types.chat import ChatCompletion, ChatCompletionChunk

from reme.components.agent_wrapper import AsAgentWrapper
from reme.components.agent_wrapper.agentscope.provider_finish import observe_provider_finish
from reme.components.job import BaseJob, StreamJob
from reme.core.context import ApplicationContext
from reme.enumeration import ChunkEnum
from reme.schema import Response


ANSWER = "The meeting is on Friday."
BUDGET = "AgentScope reply ended: exceed_max_iters"
PLACEHOLDER = "The maximum reasoning-acting iterations are exceeded."


class OfflineModel(DeepSeekChatModel):
    """Substitute the provider I/O only, retaining the native completion parser."""

    def __init__(self, case, text, reason):
        self.case, self.text, self.reason = case, text, reason
        self.model = "offline"
        self.context_size = 10000
        self.formatter = SimpleNamespace(supported_input_media_types=[])
        self.raise_on_content_filter = False

    async def count_tokens(self, messages, tools):
        return 10

    async def __call__(self, **kwargs):
        choice = kwargs.get("tool_choice")
        if self.case not in ("normal", "immediate-length") and not (choice and choice.mode == "none"):
            return ChatResponse(
                content=[ThinkingBlock(thinking="searching")], is_last=True,
                usage=ChatUsage(input_tokens=1, output_tokens=1, time=0),
            )
        if self.case == "provider-error":
            raise RuntimeError("offline provider error")
        if self.case == "interrupt":
            raise asyncio.CancelledError()
        response = ChatCompletion(
            id="offline", created=0, model=self.model, object="chat.completion",
            choices=[dict(index=0, finish_reason=self.reason, message=dict(role="assistant", content=self.text))],
            usage=dict(prompt_tokens=2, completion_tokens=1, total_tokens=3),
        )
        return self._parse_completion_response(datetime.now(), response)


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True], ids=["reply", "queue"])
@pytest.mark.parametrize(("case", "text", "reason", "native", "answer"), [
    ("normal", ANSWER, "stop", "completed", ANSWER),
    ("budget", ANSWER, "stop", "exceed_max_iters", ANSWER),
    ("blank", "  ", "stop", "exceed_max_iters", BUDGET),
    ("length", "The meeting is", "length", "exceed_max_iters", BUDGET),
    ("provider-error", None, None, None, "RuntimeError: offline provider error"),
    ("interrupt", None, None, "interrupted", "AgentScope reply ended: interrupted"),
    ("placeholder", PLACEHOLDER, "stop", "exceed_max_iters", BUDGET),
    ("immediate-length", "The meeting is", "length", "completed", "Provider finish_reason=length"),
], ids=["normal", "budget", "blank", "length", "provider-error", "interrupt", "placeholder", "immediate-length"])
async def test_candidate_answer(tmp_path, monkeypatch, stream, case, text, reason, native, answer):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "plugins/lme/src"))
    step_type = import_module("reme_lme.agentic_answer").LmeAgenticAnswerStep
    app = ApplicationContext(workspace_dir=str(tmp_path))
    wrapper = AsAgentWrapper(app_context=app, as_llm="")
    wrapper.as_llm = SimpleNamespace(model=OfflineModel(case, text, reason))
    monkeypatch.setattr(wrapper, "_resolve_job_tools", lambda names: [])
    queue = asyncio.Queue() if stream else None
    result = Response()
    job = (StreamJob if stream else BaseJob)(app_context=app, name="answer", track_execution=True)
    job.step_specs = [(step_type, {"app_context": app, "agent_wrapper": wrapper})]
    await job(query="When?", stream_queue=queue, response=result)
    chunks = [queue.get_nowait() for _ in range(queue.qsize())] if stream else []

    assert result.success is (case == "normal")
    assert result.answer == answer
    record, = app.get_job_status()["answer"]
    assert record["status"] == ("succeeded" if case == "normal" else "failed")
    if case == "provider-error":
        if stream:
            assert chunks[-2].chunk_type == ChunkEnum.ERROR
            assert chunks[-2].chunk == "offline provider error"
            assert chunks[-1].done
        else:
            assert result.metadata["reme.job_error"]["type"] == "RuntimeError"
        return
    raw = result.metadata["raw"]
    assert raw["message"]["finished_reason"] == native
    assert raw["provider_finish_reason"] == reason
    if native == "exceed_max_iters":
        assert result.metadata["status"] == "failed"
        assert result.metadata["error"] == BUDGET
        assert record["error"] == ("Exceeded max iterations" if stream else BUDGET)
    if stream:
        assert chunks[-1].done
        end, = [chunk for chunk in chunks if chunk.chunk_type == ChunkEnum.REPLY_END]
        expected = "completed" if case == "normal" else "interrupted" if case == "interrupt" else "failed"
        assert end.status == end.chunk["status"] == expected
        assert end.chunk["result"] == answer
        assert end.chunk["raw"] == raw
        if native == "exceed_max_iters":
            assert end.metadata["error"] == BUDGET
            assert end.metadata["native"]["finished_reason"] == native
            assert any(
                c.chunk_type == ChunkEnum.ERROR and c.metadata["native"]["type"] == "EXCEED_MAX_ITERS"
                for c in chunks
            )


class WireStream:
    """Chat Completions can send usage after the final choice."""

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        pass

    async def __aiter__(self):
        for choices in ([dict(index=0, delta=dict(content="half"), finish_reason="length")], []):
            yield ChatCompletionChunk(id="offline", created=0, model="offline", object="chat.completion.chunk",
                                      choices=choices)


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [DeepSeekChatModel, OpenAIChatModel])
async def test_wire_parsers_isolate_turns_and_keep_last_choice(cls):
    # Use real SDK parsers without constructing an HTTP client.
    model = object.__new__(cls)
    model.raise_on_content_filter = model.raise_on_refusal = False
    first, second = observe_provider_finish(model), observe_provider_finish(model)
    now = datetime.now()
    response = ChatCompletion(id="offline", created=0, model="offline", object="chat.completion",
                              choices=[dict(index=0, finish_reason="stop", message=dict(role="assistant", content=ANSWER))])
    first._parse_completion_response(now, response)
    assert [part async for part in second._parse_stream_response(now, WireStream())]
    assert (first.provider_finish_reason, second.provider_finish_reason) == ("stop", "length")
    assert not hasattr(model, "provider_finish_reason")


@pytest.mark.parametrize(("reason", "native_error", "stream_error"), [
    (None, None, None),
    ("stop", {"message": "provider failed"}, None),
    ("stop", None, "previous stream failure"),
])
def test_budget_text_requires_positive_completion_evidence(monkeypatch, reason, native_error, stream_error):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "plugins/lme/src"))
    select_answer = import_module("reme_lme.agentic_answer")._answer
    outcome = dict(status="failed", error=BUDGET, result=ANSWER, raw={
        "message": {"finished_reason": "exceed_max_iters", "error": native_error},
        "provider_finish_reason": reason,
    })
    assert select_answer(outcome, stream_error) == (False, BUDGET)
