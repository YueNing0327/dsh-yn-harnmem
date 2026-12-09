"""LongMemEval agentic-answer step."""

import os

from reme.enumeration import ChunkEnum
from reme.schema import AgentReply, StreamChunk, collect_reply
from reme.steps.base_step import BaseStep
from reme.steps.index._dedup import _ToolContextDedupMixin
from reme.utils.counter import global_counter_inc

_BUDGET_ERROR = "AgentScope reply ended: exceed_max_iters"
_BUDGET_PLACEHOLDER = "The maximum reasoning-acting iterations are exceeded."


def _answer(outcome: AgentReply, stream_error: str | None) -> tuple[bool, str]:
    """Choose judge text independently of the native execution status."""
    raw = outcome["raw"]
    native = (raw.get("message") or {}) if "provider_finish_reason" in raw else {}
    reason = raw.get("provider_finish_reason")
    text = outcome["result"].strip()
    diagnostic = outcome["error"] or stream_error
    if native.get("error"):
        return False, diagnostic or native["error"].get("message") or "AgentScope reply failed"
    if (
        outcome["status"] == "completed"
        and raw.get("provider_finish_supported", "provider_finish_reason" in raw)
        and reason != "stop"
    ):
        return False, diagnostic or f"Provider finish_reason={reason or 'unknown'}"
    if not text or text in (_BUDGET_PLACEHOLDER, _BUDGET_ERROR):
        return False, diagnostic or "No final answer"
    if (
        outcome["status"] == "failed"
        and native.get("finished_reason") == "exceed_max_iters"
        and outcome["error"] == _BUDGET_ERROR
        and reason == "stop"
        and stream_error is None
    ):
        return False, text
    if native and outcome["status"] != "completed":
        return False, diagnostic or f"AgentScope reply ended: {native.get('finished_reason')}"
    return outcome["status"] == "completed" and diagnostic is None, diagnostic or text


class LmeAgenticAnswerStep(BaseStep):
    """Answer a LongMemEval query with the ReAct agent and workspace tools."""

    # Reasoning-round budget. The AgentScope wrapper converts it to the
    # backend's iteration-counting semantics; other backends ignore it.
    MAX_ITERATION = 10
    TOOL_CONTEXT_PREFIX: str = "lme_agentic_answer"
    JOB_TOOLS: list[str] = ["search", "add_draft", "read_all_draft", "read"]
    INJECTED_JOB_KWARGS: dict = {"read_step_format_session": True}

    def _injected_job_kwargs(self, query: str) -> dict:
        """Enable query-aware session compression when requested."""
        injected = dict(self.INJECTED_JOB_KWARGS)
        if self.context is not None and self.context.get("compress_session"):
            injected["_search"] = {
                "_compress": {"session": "true"},
                "queries": [query],
                "type": "query-aware",
            }
        return injected

    async def execute(self):
        """Answer the current query and store the result in the response."""
        assert self.context is not None
        query: str = self.context.get("query", "")
        query_time: str | None = self.context.get("query_time")

        if not query:
            self.context.response.success = False
            self.context.response.answer = "Skipped: empty query"
            return self.context.response

        # Build system prompt with optional temporal context
        sys_prompt = self.get_prompt("system_prompt")
        if query_time:
            sys_prompt += "\n" + self.prompt_format("temporal_hint", query_time=query_time)

        if self.app_context is not None:
            tool_context_id = (
                f"{self.TOOL_CONTEXT_PREFIX}_{os.getpid()}_"
                f"{global_counter_inc(self.app_context.metadata, [self.TOOL_CONTEXT_PREFIX])}"
            )
        else:
            tool_context_id = f"{self.TOOL_CONTEXT_PREFIX}_{os.getpid()}_local"
        wrapper_kwargs = {
            "system_prompt": sys_prompt,
            "job_tools": list(self.JOB_TOOLS),
            "capture_provider_finish": True,
            "react_config": {"max_iters": self.MAX_ITERATION},
            "tool_context_id": tool_context_id,
        }
        if injected_job_kwargs := self._injected_job_kwargs(f"{query}(query time: {query_time})"):
            wrapper_kwargs["injected_job_kwargs"] = injected_job_kwargs

        # The expected budget ERROR remains on the real queue. Track other errors
        # separately so a later budget event cannot hide a transport failure.
        stream_error = self.context.stream_error

        def observe_error(kind, metadata, payload):
            nonlocal stream_error
            if (
                kind == ChunkEnum.ERROR
                and metadata.get("will_retry") is not True
                and (metadata.get("native") or {}).get("type") != "EXCEED_MAX_ITERS"
            ):
                stream_error = str(payload)

        async def forward(chunk: StreamChunk):
            observe_error(chunk.chunk_type, chunk.metadata, chunk.chunk)
            if chunk.chunk_type == ChunkEnum.REPLY_END and isinstance(chunk.chunk, dict):
                outcome = chunk.chunk
                success, answer = _answer(outcome, stream_error)
                if not success and "provider_finish_reason" in outcome["raw"]:
                    status = "failed" if outcome["status"] == "completed" else outcome["status"]
                    error = outcome["error"] or stream_error or answer
                    chunk = chunk.model_copy(
                        update={
                            "status": status,
                            "chunk": {**outcome, "status": status, "error": error, "result": answer},
                            "metadata": {**chunk.metadata, "error": error},
                        },
                    )
            await self.context.add_stream_chunk(chunk)

        try:
            if self.context.stream:
                result = await collect_reply(
                    self.agent_wrapper.reply_stream(query, **wrapper_kwargs),
                    on_chunk=forward,
                )
            else:
                result = await self.agent_wrapper.reply(query, **wrapper_kwargs)
                for event in result["events"]:
                    observe_error(event["chunk_type"], event["metadata"], event["chunk"])
        finally:
            if self.app_context is not None:
                self.app_context.metadata.get(_ToolContextDedupMixin.TOOL_CONTEXTS_KEY, {}).pop(tool_context_id, None)
        text = result["result"].strip()
        self.context.response.metadata.update(result)

        self.logger.debug(f"[{self.name}] response: {text!r}")

        self.context.response.success, self.context.response.answer = _answer(result, stream_error)
        if not self.context.response.success and "provider_finish_reason" in result["raw"]:
            self.failure_reason = result["error"] or stream_error or self.context.response.answer
            if result["status"] == "completed":
                self.context.response.metadata.update(status="failed", error=self.failure_reason)
        self.context.response.metadata.update(
            {
                "query": query,
                "query_time": query_time,
                "sys_prompt": sys_prompt,
                "response": text,
            },
        )
        return self.context.response
