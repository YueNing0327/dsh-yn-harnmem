"""Use ReMe's authorized model and write a content-free selection ledger."""

import asyncio
from contextlib import aclosing
from datetime import datetime, timezone
from hashlib import sha256
from inspect import isawaitable
import json
from math import isfinite
import os
from pathlib import Path
import re
from time import monotonic

from agentscope.message import AssistantMsg, SystemMsg, TextBlock, UserMsg

from . import ModelSelection

_ROLES = {"system": SystemMsg, "user": UserMsg, "assistant": AssistantMsg}
_RECEIPT_ID = re.compile(r"[A-Za-z0-9_.:-]{1,160}\Z")
_TOKEN_LIMITS = {
    "openai": "max_completion_tokens",
    "openai_response": "max_output_tokens",
    "deepseek": "max_tokens",
    "moonshot": "max_tokens",
    "xai": "max_tokens",
}
_DEFAULT_MODEL_TIMEOUT = 20.0
_COMPLETED_REASONS = frozenset({
    "COMPLETED",
    "COMPLETE",
    "STOP",
    "END_TURN",
    "LENGTH",
    "MAX_TOKENS",
    "TOOL_CALLS",
    "FUNCTION_CALL",
})
_INTERRUPTED_REASONS = frozenset({
    "INTERRUPTED",
    "TIMEOUT",
    "TIMED_OUT",
    "DEADLINE_EXCEEDED",
    "INCOMPLETE",
})
_CANCELLED_REASONS = frozenset({"CANCELLED", "CANCELED", "ABORTED"})


class SelectorTimeoutError(TimeoutError):
    """Explicit timeout/interruption error so core.mjs never misclassifies it as invalid JSON."""

    def __init__(self, message="TwinWake model selector timed out", *, reason="model_timeout"):
        super().__init__(message)
        self.reason = reason


class SelectorCancelledError(RuntimeError):
    """Explicit cancellation error reported by a model response."""

    def __init__(self, message="TwinWake model selector was cancelled", *, reason="model_cancelled"):
        super().__init__(message)
        self.reason = reason


def _is_timeout_exception(exc: BaseException) -> bool:
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return True
    for cls in type(exc).__mro__:
        if "timeout" in cls.__name__.lower():
            return True
    return False


def _normalize_reason(value):
    if value is None:
        return None
    if hasattr(value, "name") and isinstance(value.name, str):
        return value.name.strip().upper()
    if hasattr(value, "value") and isinstance(value.value, str):
        return value.value.strip().upper()
    if isinstance(value, str) and value.strip():
        return value.strip().upper()
    return None


def _extract_terminal_state(reply):
    """Inspect both top-level attributes and metadata. Interruption/cancellation wins."""
    reasons = []
    for attr in ("finished_reason", "finish_reason", "status", "stop_reason"):
        reason = _normalize_reason(getattr(reply, attr, None))
        if reason:
            reasons.append(reason)

    metadata = getattr(reply, "metadata", None)
    if isinstance(metadata, dict):
        if metadata.get("cancelled") is True or metadata.get("canceled") is True:
            return "cancelled", "CANCELLED"
        if metadata.get("interrupted") is True or metadata.get("incomplete") is True:
            return "interrupted", "INTERRUPTED"
        if metadata.get("stream_completed") is False or metadata.get("completed") is False:
            return "interrupted", "INCOMPLETE"
        for key in ("finished_reason", "finish_reason", "status", "stop_reason", "state"):
            reason = _normalize_reason(metadata.get(key))
            if reason:
                reasons.append(reason)

    if getattr(reply, "is_complete", None) is False or getattr(reply, "completed", None) is False:
        return "interrupted", "INCOMPLETE"

    # Explicit interruption/cancellation always takes priority over any completed token.
    for r in reasons:
        if r in _CANCELLED_REASONS:
            return "cancelled", r
    for r in reasons:
        if r in _INTERRUPTED_REASONS:
            return "interrupted", r
    for r in reasons:
        if r in _COMPLETED_REASONS:
            return "completed", r
    return None, reasons[0] if reasons else None


def _extract_reply_text(reply):
    content = getattr(reply, "content", None)
    if isinstance(content, str):
        return content
    if isinstance(content, (list, tuple)):
        parts = []
        for block in content:
            if isinstance(block, TextBlock):
                parts.append(block.text)
            elif isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                parts.append(block["text"])
            elif hasattr(block, "text") and isinstance(getattr(block, "text"), str):
                parts.append(block.text)
        return "".join(parts)
    if isinstance(reply, dict):
        val = reply.get("content")
        if isinstance(val, str):
            return val
    return ""


def _is_response_like(obj) -> bool:
    if obj is None:
        return True
    for attr in ("finished_reason", "finish_reason", "metadata", "content", "usage", "is_complete"):
        if hasattr(obj, attr):
            return True
    return False


def _parse_model_reply(reply):
    if reply is None:
        raise SelectorTimeoutError("TwinWake model returned no reply (interrupted)", reason="model_timeout")

    state, detail = _extract_terminal_state(reply)
    if state == "cancelled":
        raise SelectorCancelledError(f"TwinWake model reply cancelled ({detail})", reason="model_cancelled")
    if state == "interrupted":
        # Reject partial text on any interrupted / incomplete response.
        raise SelectorTimeoutError(f"TwinWake model reply interrupted ({detail})", reason="model_timeout")

    text = _extract_reply_text(reply)
    usage = getattr(reply, "usage", None)

    # Explicit COMPLETED with empty text must NOT be misclassified as timeout;
    # return empty string so core.mjs classifies it as invalid_model_response.
    if state == "completed":
        return ModelSelection(
            text,
            getattr(reply, "id", None),
            getattr(usage, "input_tokens", None),
            getattr(usage, "output_tokens", None),
        )

    if not text.strip() and usage is None:
        raise SelectorTimeoutError(
            "TwinWake model returned empty text with no usage (interrupted)",
            reason="model_timeout",
        )
    return ModelSelection(
        text,
        getattr(reply, "id", None),
        getattr(usage, "input_tokens", None),
        getattr(usage, "output_tokens", None),
    )


async def _configured_select(step, call):
    config = step.app_context.components["as_llm"]["default"]
    backend = config.backend
    count = call["max_tokens"]
    if backend in _TOKEN_LIMITS:
        options = {_TOKEN_LIMITS[backend]: count}
        if backend == "openai":
            options["extra_headers"] = {
                "X-Bench-System": "reme-twinwake",
                "X-Bench-Phase": call["stage"],
                "X-Bench-Item": call["request_id"],
            }
    elif backend == "anthropic":
        options = {"extra_body": {"max_tokens": count}}
    elif backend == "gemini":
        options = {"max_output_tokens": count}
    elif backend == "dashscope":
        options = {"max_tokens": count}
    elif backend == "ollama":
        options = {"options": {"num_predict": count}}
    else:
        raise ValueError("Unsupported configured TwinWake model backend")
    # Resolve from trusted application bindings, independent of HTTP body extras.
    messages = [_ROLES[m["role"]](name=m["role"], content=m["content"]) for m in call["messages"]]
    reply = await config.model(messages, **options)
    if hasattr(reply, "__aiter__"):
        final = None
        async with aclosing(reply):
            async for item in reply:
                state, detail = _extract_terminal_state(item)
                if state == "cancelled":
                    raise SelectorCancelledError(
                        f"TwinWake model stream cancelled ({detail})",
                        reason="model_cancelled",
                    )
                if state == "interrupted":
                    raise SelectorTimeoutError(
                        f"TwinWake model stream interrupted ({detail})",
                        reason="model_timeout",
                    )
                final = item
        reply = final
    return _parse_model_reply(reply)


def _record(path: Path, row):
    path.parent.mkdir(parents=True, exist_ok=True)
    data = (json.dumps(row, ensure_ascii=True, allow_nan=False, separators=(",", ":")) + "\n").encode()
    fd = os.open(path, os.O_APPEND | os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        if os.write(fd, data) != len(data):
            raise OSError("Incomplete TwinWake ledger write")
    finally:
        os.close(fd)


def _safe_record(path: Path, row, step=None):
    """Best-effort ledger write that never masks an in-flight exception."""
    try:
        _record(path, row)
    except Exception as exc:
        logger = getattr(step, "logger", None)
        if logger is not None:
            try:
                logger.warning("TwinWake ledger write failed (%s)", type(exc).__name__)
            except Exception:
                pass


def _count(value):
    return value if type(value) is int and value >= 0 else None


def _cost(value):
    return value if type(value) in (int, float) and value >= 0 and isfinite(value) else None


def build_selector(step, settings, request_id, *, model_timeout=_DEFAULT_MODEL_TIMEOUT):
    ledger = settings.ledger or step.workspace_path / ".reme" / "twinwake-selection.jsonl"
    called = False

    async def select(call):
        nonlocal called
        if called:
            raise RuntimeError("TwinWake only allows one selection per query")
        called = True
        wire = json.dumps({"messages": call["messages"], "max_tokens": call["max_tokens"]},
                          ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode()
        base = {"request_id": request_id, "request_sha256": sha256(wire).hexdigest(), "stage": "r11-pin", "model_kind": settings.model_kind,
                "timestamp": datetime.now(timezone.utc).isoformat(), "max_tokens": call["max_tokens"]}
        _safe_record(ledger, {**base, "event": "started"}, step)
        start = monotonic()
        loop = asyncio.get_running_loop()
        deadline_loop = loop.time() + model_timeout
        result = ModelSelection(None)
        status = "failed"
        error_type = None
        try:
            async with asyncio.timeout_at(deadline_loop) as cm:
                if settings.select is None:
                    result = await _configured_select(step, call)
                else:
                    raw = settings.select(call)
                    raw = await raw if isawaitable(raw) else raw
                    if isinstance(raw, ModelSelection):
                        result = raw
                    elif isinstance(raw, (str, dict)):
                        result = ModelSelection(raw)
                    elif _is_response_like(raw):
                        result = _parse_model_reply(raw)
                    else:
                        result = ModelSelection(raw)
            # Guard against callbacks that swallow CancelledError and still return past deadline.
            if cm.expired() or loop.time() >= deadline_loop:
                raise SelectorTimeoutError(
                    f"TwinWake model selector returned after deadline ({model_timeout}s)",
                    reason="model_timeout",
                )
            status = "returned"
            return result.value
        except SelectorTimeoutError as exc:
            status = "timeout"
            error_type = exc.reason
            raise
        except SelectorCancelledError as exc:
            status = "cancelled"
            error_type = exc.reason
            raise
        except asyncio.CancelledError:
            # External caller cancellation MUST propagate verbatim.
            status = "cancelled"
            error_type = "CancelledError"
            raise
        except Exception as exc:
            if _is_timeout_exception(exc):
                status = "timeout"
                error_type = "model_timeout"
                raise SelectorTimeoutError(
                    f"TwinWake model selector timed out ({type(exc).__name__})",
                    reason="model_timeout",
                ) from None
            error_type = type(exc).__name__
            raise
        finally:
            receipt = result.response_id
            row = {
                **base,
                "event": status,
                "elapsed_ms": round((monotonic() - start) * 1000),
                "response_id_sha256": sha256(receipt.encode()).hexdigest()
                if isinstance(receipt, str) and _RECEIPT_ID.fullmatch(receipt) else None,
                "input_tokens": _count(result.input_tokens),
                "output_tokens": _count(result.output_tokens),
                "cost": _cost(result.cost),
            }
            if error_type is not None:
                row["error_type"] = error_type
            # Terminal ledger failure MUST NEVER overwrite the original exception.
            _safe_record(ledger, row, step)

    return select
