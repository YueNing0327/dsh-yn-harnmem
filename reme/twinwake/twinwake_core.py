"""Persistent async host bridge for TwinWake R18 with corpus/index caching.

Model transport and accounting stay in the host. Bridge preparation/finalization
timeouts are decoupled from the model selector timeout. Each subprocess lives in
an isolated `_BridgeGeneration` so restarts/EOF never cross-contaminate waiters.
"""

import asyncio
from collections import OrderedDict, deque
import contextvars
import inspect
import json
import os
from pathlib import Path
from time import monotonic
from uuid import uuid4
import weakref


_BRIDGE = Path(__file__).resolve().with_name("bridge.mjs")
_DEFAULT_BRIDGE_TIMEOUT = 30.0
_DEFAULT_POOL_WORKERS = 4
_MAX_POOL_WORKERS = 16
_CORPUS_CACHE_LIMIT = 8
_SOURCE_STORE_LIMIT = 65536
_STDERR_MAX_LINES = 40
_STDERR_LINE_LIMIT = 300
_CANCEL_WRITE_TIMEOUT = 0.5
_SHUTDOWN_WAIT_TIMEOUT = 2.0


def _configured_worker_count() -> int:
    raw = os.getenv("TWINWAKE_BRIDGE_WORKERS")
    if not raw:
        return _DEFAULT_POOL_WORKERS
    try:
        val = int(raw)
        return max(1, min(_MAX_POOL_WORKERS, val))
    except ValueError:
        return _DEFAULT_POOL_WORKERS


class BridgeError(RuntimeError):
    """Base error for TwinWake Node bridge failures."""

    def __init__(self, message, *, stderr_tail="", reason="bridge_error"):
        super().__init__(message)
        self.stderr_tail = stderr_tail
        self.reason = reason


class BridgeTimeoutError(BridgeError, TimeoutError):
    """Raised when the local Node bridge exceeds its start/sync/prepare/finalize budget."""

    def __init__(self, message, *, stage="bridge", stderr_tail=""):
        super().__init__(message, stderr_tail=stderr_tail, reason="bridge_timeout")
        self.stage = stage


class BridgeProcessError(BridgeError):
    """Raised when the persistent Node bridge process crashes, breaks pipe, or exits."""

    def __init__(self, message, *, returncode=None, stderr_tail=""):
        super().__init__(message, stderr_tail=stderr_tail, reason="bridge_process_error")
        self.returncode = returncode


async def _resolve(value):
    return await value if inspect.isawaitable(value) else value


def _selector_error_reason(exc):
    for attr in ("reason", "code"):
        val = getattr(exc, attr, None)
        if isinstance(val, str) and val:
            return val
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return "model_timeout"
    if isinstance(exc, asyncio.CancelledError):
        return "model_cancelled"
    return "model_error"


def _consume_task_exception(task):
    """Prevent 'Task exception was never retrieved' for detached shared sync tasks."""
    if task.cancelled():
        return
    try:
        task.exception()
    except Exception:
        pass


class _RetrieveState:
    __slots__ = (
        "req_id",
        "select",
        "context",
        "prepare_event",
        "selector_done_event",
        "result_future",
        "model_ms",
        "selector_invoked",
        "selector_task",
    )

    def __init__(self, req_id, select, loop, context):
        self.req_id = req_id
        self.select = select
        self.context = context
        self.prepare_event = asyncio.Event()
        self.selector_done_event = asyncio.Event()
        self.result_future = loop.create_future()
        self.model_ms = 0.0
        self.selector_invoked = False
        self.selector_task = None


class _BridgeGeneration:
    """Isolated state for a single Node bridge subprocess instance."""

    def __init__(self, gen_id, proc):
        self.gen_id = gen_id
        self.proc = proc
        self.write_lock = asyncio.Lock()
        self.reader_task = None
        self.stderr_task = None
        self.stderr_tail = deque(maxlen=_STDERR_MAX_LINES)
        self.pending_rpc = {}
        self.active_retrieves = {}
        self.synced_fingerprints = OrderedDict()
        self.synced_source_hashes = OrderedDict()
        self.upsert_lock = asyncio.Lock()
        self.sync_inflight = {}
        self.closed = False
        self._closing = False

    def stderr_tail_text(self):
        return "\n".join(self.stderr_tail)

    def is_alive(self):
        return not self.closed and self.proc.returncode is None

    def has_synced(self, fingerprint):
        if fingerprint in self.synced_fingerprints:
            self.synced_fingerprints.move_to_end(fingerprint)
            return True
        return False

    def mark_synced(self, fingerprint):
        self.synced_fingerprints[fingerprint] = True
        self.synced_fingerprints.move_to_end(fingerprint)
        while len(self.synced_fingerprints) > _CORPUS_CACHE_LIMIT:
            self.synced_fingerprints.popitem(last=False)

    def discard_synced(self, fingerprint):
        self.synced_fingerprints.pop(fingerprint, None)

    def mark_sources_synced(self, pairs):
        for sid, h in pairs:
            self.synced_source_hashes[sid] = h
            self.synced_source_hashes.move_to_end(sid)
        while len(self.synced_source_hashes) > _SOURCE_STORE_LIMIT:
            self.synced_source_hashes.popitem(last=False)

    def discard_sources_synced(self, source_ids):
        for sid in source_ids:
            self.synced_source_hashes.pop(sid, None)

    async def write_line(self, message, *, deadline=None, stage="bridge"):
        if self.closed or self.proc.returncode is not None or self.proc.stdin is None:
            raise BridgeProcessError(
                f"TwinWake bridge generation {self.gen_id} is not running",
                returncode=self.proc.returncode,
                stderr_tail=self.stderr_tail_text(),
            )
        wire = json.dumps(message, ensure_ascii=True, allow_nan=False).encode("utf-8") + b"\n"

        async def _locked_write():
            async with self.write_lock:
                if self.closed or self.proc.returncode is not None or self.proc.stdin is None:
                    raise BridgeProcessError(
                        f"TwinWake bridge generation {self.gen_id} exited before write",
                        returncode=self.proc.returncode,
                        stderr_tail=self.stderr_tail_text(),
                    )
                try:
                    self.proc.stdin.write(wire)
                    await self.proc.stdin.drain()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError) as exc:
                    raise BridgeProcessError(
                        f"TwinWake bridge write failed: {type(exc).__name__}",
                        returncode=self.proc.returncode,
                        stderr_tail=self.stderr_tail_text(),
                    ) from exc

        if deadline is None:
            await _locked_write()
            return

        remaining = deadline - monotonic()
        if remaining <= 0:
            raise BridgeTimeoutError(
                f"TwinWake bridge deadline expired before {stage} write",
                stage=stage,
                stderr_tail=self.stderr_tail_text(),
            )
        try:
            async with asyncio.timeout(remaining):
                await _locked_write()
        except TimeoutError:
            raise BridgeTimeoutError(
                f"TwinWake bridge timed out during {stage} write",
                stage=stage,
                stderr_tail=self.stderr_tail_text(),
            ) from None

    def fail_all(self, exc):
        self.closed = True
        for fut in list(self.pending_rpc.values()):
            if not fut.done():
                fut.set_exception(exc)
        self.pending_rpc.clear()

        for state in list(self.active_retrieves.values()):
            state.prepare_event.set()
            state.selector_done_event.set()
            if not state.result_future.done():
                state.result_future.set_exception(exc)
            if state.selector_task is not None and not state.selector_task.done():
                state.selector_task.cancel()
        self.active_retrieves.clear()

        # Do NOT cancel sync_inflight tasks here: failing pending_rpc with `exc`
        # lets shared sync tasks fail naturally with BridgeProcessError rather than
        # turning into CancelledError for followers.
        self.synced_fingerprints.clear()
        self.synced_source_hashes.clear()

    async def aclose(self):
        if self._closing:
            return
        self._closing = True
        self.closed = True

        if self.proc.returncode is None:
            try:
                if self.proc.stdin is not None:
                    wire = json.dumps({"type": "shutdown"}, ensure_ascii=True).encode("utf-8") + b"\n"
                    async with asyncio.timeout(_CANCEL_WRITE_TIMEOUT):
                        async with self.write_lock:
                            self.proc.stdin.write(wire)
                            await self.proc.stdin.drain()
                            self.proc.stdin.close()
                await asyncio.wait_for(self.proc.wait(), timeout=_SHUTDOWN_WAIT_TIMEOUT)
            except Exception:
                pass

        if self.proc.returncode is None:
            try:
                self.proc.kill()
            except ProcessLookupError:
                pass
            try:
                await self.proc.wait()
            except Exception:
                pass

        tasks = [t for t in (self.reader_task, self.stderr_task) if t is not None]
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

        transport = getattr(self.proc, "_transport", None)
        if transport is not None:
            try:
                transport.close()
            except Exception:
                pass

        self.fail_all(
            BridgeProcessError(
                f"TwinWake bridge generation {self.gen_id} closed",
                returncode=self.proc.returncode,
                stderr_tail=self.stderr_tail_text(),
            )
        )


class _PersistentBridge:
    """Manages persistent Node bridge generations with multiplexed NDJSON RPC.

    Does NOT hold a strong reference to its event loop so WeakKeyDictionary entries
    can be garbage-collected when an event loop closes.
    """

    def __init__(self, node, bridge_path):
        self._node = str(node)
        self._bridge_path = str(bridge_path)
        self._gen = None
        self._gen_seq = 0
        self._start_lock = asyncio.Lock()
        self._retired_gens = set()
        self._retire_tasks = set()
        self.in_flight = 0

    @property
    def _proc(self):
        """Compatibility accessor for tests inspecting active subprocess."""
        return self._gen.proc if self._gen is not None else None

    def stderr_tail(self):
        return self._gen.stderr_tail_text() if self._gen is not None else ""

    def is_alive(self):
        return self._gen is not None and self._gen.is_alive()

    def _retire_generation(self, gen, exc):
        if self._gen is gen:
            self._gen = None
        gen.fail_all(exc)
        if not gen._closing:
            self._retired_gens.add(gen)
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                return

            async def _drain_retired(g=gen):
                try:
                    await g.aclose()
                finally:
                    self._retired_gens.discard(g)

            task = loop.create_task(_drain_retired())
            self._retire_tasks.add(task)
            task.add_done_callback(self._retire_tasks.discard)

    async def _ensure_generation(self, *, deadline=None):
        gen = self._gen
        if gen is not None and gen.is_alive():
            return gen

        async def _start_locked():
            nonlocal gen
            async with self._start_lock:
                cur = self._gen
                if cur is not None and cur.is_alive():
                    return cur
                old = self._gen
                self._gen = None
                if old is not None:
                    await old.aclose()
                try:
                    proc = await asyncio.create_subprocess_exec(
                        self._node,
                        self._bridge_path,
                        stdin=asyncio.subprocess.PIPE,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                        limit=128 * 1024 * 1024,
                    )
                except OSError as exc:
                    raise BridgeProcessError(
                        f"Failed to spawn TwinWake bridge: {type(exc).__name__}",
                    ) from exc
                self._gen_seq += 1
                new_gen = _BridgeGeneration(self._gen_seq, proc)
                loop = asyncio.get_running_loop()
                new_gen.reader_task = loop.create_task(self._stdout_loop(new_gen))
                new_gen.stderr_task = loop.create_task(self._stderr_loop(new_gen))
                self._gen = new_gen
                return new_gen

        if deadline is None:
            return await _start_locked()
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise BridgeTimeoutError(
                "TwinWake bridge deadline expired before process start",
                stage="start",
                stderr_tail=self.stderr_tail(),
            )
        try:
            async with asyncio.timeout(remaining):
                return await _start_locked()
        except TimeoutError:
            raise BridgeTimeoutError(
                "TwinWake bridge timed out starting subprocess",
                stage="start",
                stderr_tail=self.stderr_tail(),
            ) from None

    async def aclose(self):
        gen = self._gen
        self._gen = None
        retired = list(self._retired_gens)
        self._retired_gens.clear()
        to_close = ([gen] if gen is not None else []) + retired
        if to_close:
            await asyncio.gather(*(g.aclose() for g in to_close), return_exceptions=True)
        pending_retire = list(self._retire_tasks)
        if pending_retire:
            await asyncio.gather(*pending_retire, return_exceptions=True)

    close = aclose

    async def _stderr_loop(self, gen):
        try:
            while True:
                line = await gen.proc.stderr.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").rstrip()
                if text:
                    gen.stderr_tail.append(text[:_STDERR_LINE_LIMIT])
        except asyncio.CancelledError:
            return
        except Exception:
            return

    async def _stdout_loop(self, gen):
        cancelled = False
        loop = asyncio.get_running_loop()
        try:
            while True:
                line = await gen.proc.stdout.readline()
                if not line:
                    break
                try:
                    msg = json.loads(line)
                except Exception as exc:
                    gen.stderr_tail.append(f"[host-decode-error] {type(exc).__name__}")
                    continue
                req_id = msg.get("req_id")
                msg_type = msg.get("type")

                if msg_type == "select":
                    state = gen.active_retrieves.get(req_id)
                    if state is not None:
                        state.selector_invoked = True
                        state.prepare_event.set()
                        state.selector_task = loop.create_task(
                            self._run_selector(gen, req_id, state, msg["call"]),
                            context=state.context,
                        )
                    continue

                state = gen.active_retrieves.pop(req_id, None)
                if state is not None:
                    state.prepare_event.set()
                    state.selector_done_event.set()
                    if not state.result_future.done():
                        state.result_future.set_result(msg)
                    continue

                fut = gen.pending_rpc.pop(req_id, None)
                if fut is not None and not fut.done():
                    fut.set_result(msg)
        except asyncio.CancelledError:
            cancelled = True
            return
        except Exception as exc:
            gen.stderr_tail.append(f"[stdout-loop-error] {type(exc).__name__}: {exc}")
        finally:
            if cancelled:
                if gen.proc.returncode is None:
                    try:
                        gen.proc.kill()
                    except ProcessLookupError:
                        pass
                exc = BridgeProcessError(
                    f"TwinWake bridge generation {gen.gen_id} reader cancelled",
                    returncode=gen.proc.returncode,
                    stderr_tail=gen.stderr_tail_text(),
                )
                self._retire_generation(gen, exc)
                return
            try:
                rc = await gen.proc.wait()
            except Exception:
                rc = gen.proc.returncode
            tail = gen.stderr_tail_text()
            detail = f"TwinWake bridge exited unexpectedly (gen={gen.gen_id}, code={rc})"
            if tail:
                detail += f" | stderr: {tail}"
            self._retire_generation(gen, BridgeProcessError(detail, returncode=rc, stderr_tail=tail))

    async def _send_cancel_best_effort(self, gen, req_id, reason="model_cancelled"):
        gen.active_retrieves.pop(req_id, None)
        if not gen.is_alive():
            return
        try:
            await gen.write_line(
                {"type": "cancel", "req_id": req_id, "reason": reason},
                deadline=monotonic() + _CANCEL_WRITE_TIMEOUT,
                stage="cancel",
            )
        except Exception:
            pass

    async def _run_selector(self, gen, req_id, state, call):
        t0 = monotonic()
        try:
            if not callable(state.select):
                await gen.write_line(
                    {"type": "selector_error", "req_id": req_id, "reason": "model_unavailable"},
                    deadline=monotonic() + _DEFAULT_BRIDGE_TIMEOUT,
                    stage="selector_reply",
                )
                return
            value = await _resolve(state.select(call))
            state.model_ms = round((monotonic() - t0) * 1000.0, 2)
            await gen.write_line(
                {"type": "selection", "req_id": req_id, "value": value},
                deadline=monotonic() + _DEFAULT_BRIDGE_TIMEOUT,
                stage="selector_reply",
            )
        except asyncio.CancelledError:
            state.model_ms = round((monotonic() - t0) * 1000.0, 2)
            try:
                await gen.write_line(
                    {"type": "selector_error", "req_id": req_id, "reason": "model_cancelled"},
                    deadline=monotonic() + _CANCEL_WRITE_TIMEOUT,
                    stage="selector_reply",
                )
            except Exception:
                pass
            raise
        except Exception as exc:
            state.model_ms = round((monotonic() - t0) * 1000.0, 2)
            reason = _selector_error_reason(exc)
            try:
                await gen.write_line(
                    {"type": "selector_error", "req_id": req_id, "reason": reason},
                    deadline=monotonic() + _DEFAULT_BRIDGE_TIMEOUT,
                    stage="selector_reply",
                )
            except Exception:
                pass
        finally:
            state.selector_done_event.set()

    async def _run_sync_task(self, gen, corpus_fingerprint, sources, sync_timeout):
        req_id = f"sync-{uuid4().hex}"
        loop = asyncio.get_running_loop()
        rpc_fut = loop.create_future()
        gen.pending_rpc[req_id] = rpc_fut
        deadline = monotonic() + sync_timeout
        try:
            await gen.write_line(
                {
                    "type": "sync_sources",
                    "req_id": req_id,
                    "corpus_fingerprint": corpus_fingerprint,
                    "sources": sources,
                },
                deadline=deadline,
                stage="sync",
            )
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise BridgeTimeoutError(
                    f"TwinWake bridge timed out during sync_sources ({sync_timeout}s)",
                    stage="sync",
                    stderr_tail=gen.stderr_tail_text(),
                )
            try:
                reply = await asyncio.wait_for(rpc_fut, timeout=remaining)
            except TimeoutError:
                raise BridgeTimeoutError(
                    f"TwinWake bridge timed out during sync_sources ({sync_timeout}s)",
                    stage="sync",
                    stderr_tail=gen.stderr_tail_text(),
                ) from None
            if reply.get("type") == "error":
                raise ValueError(reply.get("reason", "Invalid corpus sync request"))
            if reply.get("type") != "synced":
                raise BridgeProcessError(
                    f"Unexpected sync_sources reply: {reply.get('type')}",
                    returncode=gen.proc.returncode,
                    stderr_tail=gen.stderr_tail_text(),
                )
            gen.mark_synced(corpus_fingerprint)
            return bool(reply.get("cached"))
        finally:
            gen.pending_rpc.pop(req_id, None)

    async def sync_sources(self, gen, corpus_fingerprint, sources, *, deadline, sync_timeout=_DEFAULT_BRIDGE_TIMEOUT):
        if gen.has_synced(corpus_fingerprint) and gen.is_alive():
            return {"cached": True, "sync_ms": 0.0}

        shared_task = gen.sync_inflight.get(corpus_fingerprint)
        if shared_task is None or shared_task.done():
            loop = asyncio.get_running_loop()
            shared_task = loop.create_task(
                self._run_sync_task(gen, corpus_fingerprint, sources, sync_timeout)
            )
            gen.sync_inflight[corpus_fingerprint] = shared_task

            def _cleanup(done_task, g=gen, fp=corpus_fingerprint):
                _consume_task_exception(done_task)
                if g.sync_inflight.get(fp) is done_task:
                    g.sync_inflight.pop(fp, None)

            shared_task.add_done_callback(_cleanup)

        t0 = monotonic()
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise BridgeTimeoutError(
                "TwinWake bridge deadline expired waiting for corpus sync",
                stage="sync",
                stderr_tail=gen.stderr_tail_text(),
            )
        try:
            # Shield so cancelling any single leader or follower never aborts the shared sync task.
            cached = await asyncio.wait_for(asyncio.shield(shared_task), timeout=remaining)
            return {"cached": cached, "sync_ms": round((monotonic() - t0) * 1000.0, 2)}
        except TimeoutError:
            raise BridgeTimeoutError(
                "TwinWake bridge timed out waiting for corpus sync",
                stage="sync",
                stderr_tail=gen.stderr_tail_text(),
            ) from None

    async def upsert_delta_sources(self, gen, sources, source_hashes, *, deadline):
        """Incrementally sync only new/changed sources to this Node generation (O(delta))."""
        synced = gen.synced_source_hashes
        has_delta = False
        for src, h in zip(sources, source_hashes):
            if synced.get(src["source_id"]) != h:
                has_delta = True
                break
        if not has_delta and gen.is_alive():
            return {"upserted": 0, "sync_ms": 0.0}

        t0 = monotonic()
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise BridgeTimeoutError(
                "TwinWake bridge deadline expired before upsert_sources",
                stage="sync",
                stderr_tail=gen.stderr_tail_text(),
            )
        try:
            async with asyncio.timeout(remaining):
                async with gen.upsert_lock:
                    delta_sources = []
                    delta_pairs = []
                    for src, h in zip(sources, source_hashes):
                        sid = src["source_id"]
                        if synced.get(sid) != h:
                            delta_sources.append(src)
                            delta_pairs.append((sid, h))
                    if not delta_sources:
                        return {"upserted": 0, "sync_ms": round((monotonic() - t0) * 1000.0, 2)}

                    req_id = f"ups-{uuid4().hex}"
                    loop = asyncio.get_running_loop()
                    rpc_fut = loop.create_future()
                    gen.pending_rpc[req_id] = rpc_fut
                    try:
                        await gen.write_line(
                            {
                                "type": "upsert_sources",
                                "req_id": req_id,
                                "sources": delta_sources,
                                "source_hashes": [h for _, h in delta_pairs],
                            },
                            deadline=deadline,
                            stage="sync",
                        )
                        rem_wait = deadline - monotonic()
                        if rem_wait <= 0:
                            raise BridgeTimeoutError(
                                "TwinWake bridge timed out waiting for upsert_sources reply",
                                stage="sync",
                                stderr_tail=gen.stderr_tail_text(),
                            )
                        reply = await asyncio.wait_for(rpc_fut, timeout=rem_wait)
                    finally:
                        gen.pending_rpc.pop(req_id, None)

                    if reply.get("type") == "error":
                        raise ValueError(reply.get("reason", "Invalid upsert_sources request"))
                    if reply.get("type") != "upserted":
                        raise BridgeProcessError(
                            f"Unexpected upsert_sources reply: {reply.get('type')}",
                            returncode=gen.proc.returncode,
                            stderr_tail=gen.stderr_tail_text(),
                        )
                    gen.mark_sources_synced(delta_pairs)
                    return {
                        "upserted": len(delta_sources),
                        "sync_ms": round((monotonic() - t0) * 1000.0, 2),
                    }
        except TimeoutError:
            raise BridgeTimeoutError(
                "TwinWake bridge timed out during upsert_sources",
                stage="sync",
                stderr_tail=gen.stderr_tail_text(),
            ) from None

    async def ping(self, *, timeout=2.0):
        deadline = monotonic() + timeout
        gen = await self._ensure_generation(deadline=deadline)
        req_id = f"ping-{uuid4().hex}"
        loop = asyncio.get_running_loop()
        rpc_fut = loop.create_future()
        gen.pending_rpc[req_id] = rpc_fut
        try:
            await gen.write_line({"type": "ping", "req_id": req_id}, deadline=deadline, stage="ping")
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise BridgeTimeoutError("TwinWake bridge ping timed out", stage="ping", stderr_tail=gen.stderr_tail_text())
            try:
                return await asyncio.wait_for(rpc_fut, timeout=remaining)
            except TimeoutError:
                raise BridgeTimeoutError("TwinWake bridge ping timed out", stage="ping", stderr_tail=gen.stderr_tail_text()) from None
        finally:
            gen.pending_rpc.pop(req_id, None)

    async def retrieve(
        self,
        request,
        *,
        select=None,
        corpus_fingerprint=None,
        source_hashes=None,
        bridge_timeout=_DEFAULT_BRIDGE_TIMEOUT,
    ):
        sources = request.get("sources") if isinstance(request, dict) else None
        use_incremental = (
            source_hashes is not None
            and sources is not None
            and len(source_hashes) == len(sources)
        )
        sync_ms = 0.0
        upserted_count = 0
        loop = asyncio.get_running_loop()

        for attempt in range(2):
            prepare_deadline = monotonic() + bridge_timeout
            gen = None
            state = None
            req_id = None
            selector_invoked = False
            try:
                gen = await self._ensure_generation(deadline=prepare_deadline)
                visible_source_ids = None
                if use_incremental:
                    ups_info = await self.upsert_delta_sources(
                        gen, sources, source_hashes, deadline=prepare_deadline
                    )
                    sync_ms += ups_info["sync_ms"]
                    upserted_count += ups_info["upserted"]
                    wire_request = {k: v for k, v in request.items() if k != "sources"}
                    visible_source_ids = [s["source_id"] for s in sources]
                elif corpus_fingerprint and sources is not None:
                    sync_info = await self.sync_sources(
                        gen,
                        corpus_fingerprint,
                        sources,
                        deadline=prepare_deadline,
                        sync_timeout=bridge_timeout,
                    )
                    sync_ms += sync_info["sync_ms"]
                    wire_request = {k: v for k, v in request.items() if k != "sources"}
                else:
                    wire_request = request

                req_id = f"ret-{uuid4().hex}"
                ctx = contextvars.copy_context()
                state = _RetrieveState(req_id, select, loop, ctx)
                gen.active_retrieves[req_id] = state

                payload = {
                    "type": "retrieve",
                    "req_id": req_id,
                    "request": wire_request,
                    "has_selector": callable(select),
                }
                if visible_source_ids is not None:
                    payload["visible_source_ids"] = visible_source_ids
                    payload["expected_source_hashes"] = list(source_hashes)
                elif corpus_fingerprint:
                    payload["corpus_fingerprint"] = corpus_fingerprint
                await gen.write_line(payload, deadline=prepare_deadline, stage="prepare")

                # Stage A: wait for Node to either ask for selector or return result directly.
                remaining = prepare_deadline - monotonic()
                if remaining <= 0 and not state.prepare_event.is_set():
                    await self._send_cancel_best_effort(gen, req_id, reason="bridge_timeout")
                    raise BridgeTimeoutError(
                        f"TwinWake bridge timed out during retrieve preparation ({bridge_timeout}s)",
                        stage="prepare",
                        stderr_tail=gen.stderr_tail_text(),
                    )
                if not state.prepare_event.is_set():
                    try:
                        await asyncio.wait_for(state.prepare_event.wait(), timeout=remaining)
                    except TimeoutError:
                        await self._send_cancel_best_effort(gen, req_id, reason="bridge_timeout")
                        raise BridgeTimeoutError(
                            f"TwinWake bridge timed out during retrieve preparation ({bridge_timeout}s)",
                            stage="prepare",
                            stderr_tail=gen.stderr_tail_text(),
                        ) from None

                selector_invoked = state.selector_invoked

                # Stage B: if selector was invoked, wait for selector completion without consuming bridge_timeout.
                if state.selector_invoked:
                    await state.selector_done_event.wait()

                # Stage C: wait for Node to finalize card/result with its own fresh bridge_timeout.
                finalize_deadline = monotonic() + bridge_timeout
                remaining_fin = finalize_deadline - monotonic()
                try:
                    reply = await asyncio.wait_for(state.result_future, timeout=max(0.0, remaining_fin))
                except TimeoutError:
                    await self._send_cancel_best_effort(gen, req_id, reason="bridge_timeout")
                    raise BridgeTimeoutError(
                        f"TwinWake bridge timed out during retrieve finalization ({bridge_timeout}s)",
                        stage="finalize",
                        stderr_tail=gen.stderr_tail_text(),
                    ) from None

                msg_type = reply.get("type")
                if msg_type == "sources_missing" and attempt == 0 and use_incremental:
                    gen.discard_sources_synced(reply.get("missing_ids") or ())
                    continue
                if msg_type == "corpus_missing" and attempt == 0 and corpus_fingerprint and sources is not None:
                    gen.discard_synced(corpus_fingerprint)
                    continue
                if msg_type == "error":
                    raise ValueError(reply.get("reason", "Invalid core request"))
                if msg_type != "result":
                    raise BridgeProcessError(
                        f"TwinWake bridge returned unexpected message: {msg_type}",
                        returncode=gen.proc.returncode,
                        stderr_tail=gen.stderr_tail_text(),
                    )

                timing = dict(reply.get("timing") or {})
                timing["sync_ms"] = round(sync_ms, 2)
                timing["upserted_count"] = upserted_count
                timing["model_ms"] = round(state.model_ms, 2)
                return reply["result"], timing
            except asyncio.CancelledError:
                if state is not None and state.selector_task is not None and not state.selector_task.done():
                    state.selector_task.cancel()
                if gen is not None and req_id is not None:
                    await self._send_cancel_best_effort(gen, req_id, reason="model_cancelled")
                raise
            except BridgeProcessError:
                if state is not None:
                    selector_invoked = selector_invoked or state.selector_invoked
                if gen is not None and req_id is not None:
                    gen.active_retrieves.pop(req_id, None)
                if attempt == 0 and not selector_invoked:
                    # Safe to restart and retry once strictly before selector has started.
                    if gen is not None:
                        self._retire_generation(
                            gen,
                            BridgeProcessError(
                                f"Retiring failed bridge generation {gen.gen_id} before retry",
                                returncode=gen.proc.returncode,
                                stderr_tail=gen.stderr_tail_text(),
                            ),
                        )
                    continue
                raise
            finally:
                if gen is not None and req_id is not None:
                    gen.active_retrieves.pop(req_id, None)
                if state is not None and state.selector_task is not None and not state.selector_task.done():
                    state.selector_task.cancel()

        raise BridgeProcessError("TwinWake bridge failed after retry", stderr_tail=self.stderr_tail())


class _BridgePool:
    """Lazy multi-worker pool of persistent Node bridges (default 4 workers).

    Under low concurrency only worker 0 is started; under high concurrency
    (e.g. 24-way M02) work spreads evenly across workers by least in-flight count.
    """

    def __init__(self, node, bridge_path, worker_count=None):
        count = _configured_worker_count() if worker_count is None else max(1, min(_MAX_POOL_WORKERS, int(worker_count)))
        self.workers = [_PersistentBridge(node, bridge_path) for _ in range(count)]
        self._rr = 0

    def _pick_worker(self):
        # Prefer an idle already-alive worker first so single-request flows stay on 1 process.
        for w in self.workers:
            if w.is_alive() and w.in_flight == 0:
                return w
        # Next, if any worker is not yet started and all alive workers are busy, spin up a fresh worker.
        for w in self.workers:
            if not w.is_alive() and w.in_flight == 0:
                return w
        # Otherwise pick the worker with minimum in-flight requests (tie-break round-robin).
        n = len(self.workers)
        start = self._rr % n
        self._rr += 1
        best = self.workers[start]
        for offset in range(1, n):
            cand = self.workers[(start + offset) % n]
            if cand.in_flight < best.in_flight:
                best = cand
        return best

    async def retrieve(
        self,
        request,
        *,
        select=None,
        corpus_fingerprint=None,
        source_hashes=None,
        bridge_timeout=_DEFAULT_BRIDGE_TIMEOUT,
    ):
        worker = self._pick_worker()
        worker.in_flight += 1
        try:
            return await worker.retrieve(
                request,
                select=select,
                corpus_fingerprint=corpus_fingerprint,
                source_hashes=source_hashes,
                bridge_timeout=bridge_timeout,
            )
        finally:
            worker.in_flight -= 1

    async def aclose(self):
        await asyncio.gather(*(w.aclose() for w in self.workers), return_exceptions=True)

    close = aclose

    # Single-worker compatibility delegation to workers[0] for diagnostics & unit tests.
    @property
    def _gen(self):
        return self.workers[0]._gen

    @property
    def _proc(self):
        return self.workers[0]._proc

    @property
    def _run_sync_task(self):
        return self.workers[0]._run_sync_task

    @_run_sync_task.setter
    def _run_sync_task(self, value):
        self.workers[0]._run_sync_task = value

    def is_alive(self):
        return any(w.is_alive() for w in self.workers)

    def stderr_tail(self):
        return "\n".join(t for w in self.workers if (t := w.stderr_tail()))

    async def _ensure_generation(self, *, deadline=None):
        return await self.workers[0]._ensure_generation(deadline=deadline)

    async def sync_sources(self, gen, corpus_fingerprint, sources, *, deadline, sync_timeout=_DEFAULT_BRIDGE_TIMEOUT):
        return await self.workers[0].sync_sources(
            gen, corpus_fingerprint, sources, deadline=deadline, sync_timeout=sync_timeout
        )

    async def upsert_delta_sources(self, gen, sources, source_hashes, *, deadline):
        """Incrementally sync only new/changed sources to this Node generation (O(delta))."""
        synced = gen.synced_source_hashes
        has_delta = False
        for src, h in zip(sources, source_hashes):
            if synced.get(src["source_id"]) != h:
                has_delta = True
                break
        if not has_delta and gen.is_alive():
            return {"upserted": 0, "sync_ms": 0.0}

        t0 = monotonic()
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise BridgeTimeoutError(
                "TwinWake bridge deadline expired before upsert_sources",
                stage="sync",
                stderr_tail=gen.stderr_tail_text(),
            )
        try:
            async with asyncio.timeout(remaining):
                async with gen.upsert_lock:
                    delta_sources = []
                    delta_pairs = []
                    for src, h in zip(sources, source_hashes):
                        sid = src["source_id"]
                        if synced.get(sid) != h:
                            delta_sources.append(src)
                            delta_pairs.append((sid, h))
                    if not delta_sources:
                        return {"upserted": 0, "sync_ms": round((monotonic() - t0) * 1000.0, 2)}

                    req_id = f"ups-{uuid4().hex}"
                    loop = asyncio.get_running_loop()
                    rpc_fut = loop.create_future()
                    gen.pending_rpc[req_id] = rpc_fut
                    try:
                        await gen.write_line(
                            {
                                "type": "upsert_sources",
                                "req_id": req_id,
                                "sources": delta_sources,
                                "source_hashes": [h for _, h in delta_pairs],
                            },
                            deadline=deadline,
                            stage="sync",
                        )
                        rem_wait = deadline - monotonic()
                        if rem_wait <= 0:
                            raise BridgeTimeoutError(
                                "TwinWake bridge timed out waiting for upsert_sources reply",
                                stage="sync",
                                stderr_tail=gen.stderr_tail_text(),
                            )
                        reply = await asyncio.wait_for(rpc_fut, timeout=rem_wait)
                    finally:
                        gen.pending_rpc.pop(req_id, None)

                    if reply.get("type") == "error":
                        raise ValueError(reply.get("reason", "Invalid upsert_sources request"))
                    if reply.get("type") != "upserted":
                        raise BridgeProcessError(
                            f"Unexpected upsert_sources reply: {reply.get('type')}",
                            returncode=gen.proc.returncode,
                            stderr_tail=gen.stderr_tail_text(),
                        )
                    gen.mark_sources_synced(delta_pairs)
                    return {
                        "upserted": len(delta_sources),
                        "sync_ms": round((monotonic() - t0) * 1000.0, 2),
                    }
        except TimeoutError:
            raise BridgeTimeoutError(
                "TwinWake bridge timed out during upsert_sources",
                stage="sync",
                stderr_tail=gen.stderr_tail_text(),
            ) from None

    async def ping(self, *, timeout=2.0):
        return await self.workers[0].ping(timeout=timeout)


_LOOP_BRIDGES = weakref.WeakKeyDictionary()


def _get_bridge(node="node", bridge_path=_BRIDGE):
    loop = asyncio.get_running_loop()
    per_loop = _LOOP_BRIDGES.get(loop)
    if per_loop is None:
        per_loop = {}
        _LOOP_BRIDGES[loop] = per_loop
    worker_count = _configured_worker_count()
    key = (str(node), str(bridge_path), worker_count)
    bridge = per_loop.get(key)
    if bridge is None:
        bridge = _BridgePool(node, bridge_path, worker_count=worker_count)
        per_loop[key] = bridge
    return bridge


async def aclose(node="node", bridge_path=_BRIDGE):
    """Gracefully stop persistent bridge pool(s) matching (node, bridge_path) on the current loop."""
    loop = asyncio.get_running_loop()
    per_loop = _LOOP_BRIDGES.get(loop)
    if not per_loop:
        return
    target = (str(node), str(bridge_path))
    matched = [k for k in list(per_loop) if k[:2] == target]
    bridges = [per_loop.pop(k) for k in matched]
    if bridges:
        await asyncio.gather(*(b.aclose() for b in bridges), return_exceptions=True)


async def close_all_bridges():
    """Gracefully stop all persistent bridges associated with the current event loop."""
    loop = asyncio.get_running_loop()
    per_loop = _LOOP_BRIDGES.pop(loop, None)
    if not per_loop:
        return
    await asyncio.gather(*(bridge.aclose() for bridge in per_loop.values()), return_exceptions=True)


# Backward-compatible alias
close_bridge = aclose


async def retrieve(
    request,
    select=None,
    audit=None,
    node="node",
    *,
    corpus_fingerprint=None,
    source_hashes=None,
    bridge_timeout=_DEFAULT_BRIDGE_TIMEOUT,
    timing_out=None,
):
    """Run one schema-v1 request over the persistent Node bridge pool.

    Callbacks can be synchronous or async. When `source_hashes` is supplied,
    only new/changed sources are incrementally upserted per worker (O(delta))
    and `visible_source_ids` enforces strict per-request physical isolation.
    """
    bridge = _get_bridge(node=node, bridge_path=_BRIDGE)
    result, timing = await bridge.retrieve(
        request,
        select=select,
        corpus_fingerprint=corpus_fingerprint,
        source_hashes=source_hashes,
        bridge_timeout=bridge_timeout,
    )
    if isinstance(timing_out, dict):
        timing_out.update(timing)
    if callable(audit):
        await _resolve(audit(dict(result["trace"])))
    return result
