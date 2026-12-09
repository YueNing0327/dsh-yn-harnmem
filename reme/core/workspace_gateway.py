"""Offline, opt-in administrative entry point. Never registered as a model job.

The operator protects deployment policy and bearer secrets using OS permissions.
Caller-supplied items, scopes, paths or actor fields never select a storage root.
This is not a sandbox against a process which already has raw access to that root.
"""

import hashlib
import hmac
import json
import re
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

import yaml

from .workspace_imports import FatalImportError, ImportJournal, manifest_sha256 as digest_manifest, provenance
from .workspace_instances import WorkspaceContext, WorkspaceDefinition, WorkspaceRegistry

_IMPORT = "memory:import"
_APPROVE = "memory:import_approve"
_REVERT = "memory:import_revert"
_READ = "memory:read"
_CAPABILITIES = {_IMPORT, _APPROVE, _REVERT, _READ}
_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,127}\Z")
_HASH = re.compile(r"[a-f0-9]{64}\Z")


def _strings(values, label):
    if not isinstance(values, list) or not all(isinstance(x, str) and x for x in values):
        raise ValueError(f"{label} must be a list of names")
    if len(values) != len(set(values)):
        raise ValueError(f"duplicate in {label}")
    return frozenset(values)


def scoped_manifest_sha256(workspace_id, items):
    """Public preview identity; never accept the same reviewed hash in another zone."""
    data = json.dumps(["harnmem-manifest-v1", workspace_id, digest_manifest(items)], separators=(",", ":"))
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def _scoped_hash(workspace_id, import_id, manifest_hash):
    data = json.dumps(["harnmem-review-v1", workspace_id, import_id, manifest_hash], separators=(",", ":"))
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def _note_identity(raw):
    text = raw.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
    fields, body = {}, text
    if text.startswith("---\n"):
        split = re.match(r"\A---\n(.*?)^---[ \t]*(?:\n|\Z)(.*)\Z", text, re.S | re.M)
        if split is None:
            raise ValueError("cannot inventory malformed Markdown frontmatter")
        fields, body = yaml.safe_load(split[1]) or {}, split[2]
        if not isinstance(fields, dict):
            raise ValueError("cannot inventory non-mapping Markdown frontmatter")
    return (fields.get("harnmem_id"), fields.get("harnmem_scope"), fields.get("harnmem_workspace_id"),
            hashlib.sha256(body.encode("utf-8")).hexdigest())


def _screen_duplicates(instance, items):
    """Re-run destination-side checks on this root only; never take ownership by deduplication."""
    pending = [(i.path, _note_identity(i.content)) for i in items]

    def compare(path, ident, others):
        legacy_id, scope, wid, body_hash = ident
        for other_path, (other_id, other_scope, other_wid, other_body) in others:
            if path == other_path:
                continue  # byte equality/conflict and ownership belong to the transaction
            if legacy_id and legacy_id == other_id:
                raise ValueError(f"legacy id already assigned at {other_path}; review {path}")
            if other_body == body_hash and (other_scope is None or (scope, wid) == (other_scope, other_wid)):
                raise ValueError(f"duplicate body requires review at {other_path}: {path}")

    for pos, (path, identity) in enumerate(pending):
        compare(path, identity, pending[:pos])
    for other_path, raw in instance.iter_documents():
        other = [(other_path, _note_identity(raw))]
        for path, identity in pending:
            compare(path, identity, other)


@dataclass(frozen=True)
class _Principal:
    actor_id: str
    token_digest: str
    workspaces: frozenset[str]
    capabilities: frozenset[str]


class WorkspaceGateway:
    """Construct once per host from trusted configuration; only pass tokens to operations."""

    @classmethod
    def from_file(cls, policy_path):
        return cls(json.loads(Path(policy_path).read_text(encoding="utf-8-sig")))

    def __init__(self, policy):
        definitions = []
        seen, mapped = set(), set()
        for row in policy["workspaces"]:
            wid, kind = row["workspace_id"], row["kind"]
            legacy = _strings(row.get("legacy_workspace_ids", []), "legacy_workspace_ids")
            root = Path(row["root"])
            if not _ID.fullmatch(wid) or wid in seen or not root.is_absolute():
                raise ValueError("invalid workspace registration")
            if kind not in {"workspace", "shared"} or (kind == "shared") != (wid == "legacy-shared"):
                raise ValueError("invalid shared archive registration")
            if (kind == "shared" and legacy) or mapped & legacy or not all(_ID.fullmatch(x) for x in legacy):
                raise ValueError("ambiguous legacy workspace mapping")
            seen.add(wid)
            mapped.update(legacy)
            definitions.append(WorkspaceDefinition(wid, root, kind, legacy))
        self._workspaces = tuple(definitions)
        self._principals = []
        hashes, actors = set(), set()
        for row in policy["administrators"]:
            actor, hashed = row["actor_id"], row["token_sha256"]
            ids = _strings(row["workspaces"], "workspaces")
            caps = _strings(row["capabilities"], "capabilities")
            if not isinstance(actor, str) or not actor.strip() or actor in actors or hashed in hashes:
                raise ValueError("duplicate or invalid credential registration")
            if not _HASH.fullmatch(hashed) or not ids or not ids <= seen or not caps or not caps <= _CAPABILITIES:
                raise ValueError("invalid administrator policy")
            hashes.add(hashed)
            actors.add(actor)
            self._principals.append(_Principal(actor, hashed, ids, caps))
        self._registry = WorkspaceRegistry(definitions, recover=lambda d: ImportJournal(d.root).recover())

    @property
    def workspaces(self):
        return self._workspaces

    def _context(self, token, workspace_id, capability):
        if not isinstance(token, str) or not token or len(token) > 4096:
            raise PermissionError("not authorized")
        hashed = hashlib.sha256(token.encode("utf-8")).hexdigest()
        for who in self._principals:
            if hmac.compare_digest(who.token_digest, hashed) and workspace_id in who.workspaces and capability in who.capabilities:
                return WorkspaceContext(workspace_id, who.actor_id, who.capabilities, request_id=uuid4().hex)
        raise PermissionError("not authorized")

    @asynccontextmanager
    async def _operation(self, token, wid, capability):
        context = self._context(token, wid, capability)
        async with self._registry.lease(context, capability) as instance:
            try:
                yield context, instance, ImportJournal(instance.definition.root)
            except FatalImportError:
                instance.quarantine()
                raise

    @staticmethod
    def _check_scope(definition, items):
        for item in items:
            scope, legacy = provenance(item)
            if (scope == "shared") != (definition.kind == "shared") or (
                scope != "shared" and legacy not in definition.legacy_workspace_ids
            ):
                raise PermissionError("source not assigned to this workspace")

    async def preview(self, token, workspace_id, items):
        async with self._operation(token, workspace_id, _IMPORT) as (_, inst, journal):
            items = tuple(items)
            self._check_scope(inst.definition, items)
            _screen_duplicates(inst, items)
            return {**journal.preview(items), "workspace_id": workspace_id, "manifest_sha256": scoped_manifest_sha256(workspace_id, items)}

    async def prepare(self, token, workspace_id, items, *, idempotency_key, manifest_sha256):
        async with self._operation(token, workspace_id, _IMPORT) as (ctx, inst, journal):
            items = tuple(items)
            self._check_scope(inst.definition, items)
            _screen_duplicates(inst, items)
            if manifest_sha256 != scoped_manifest_sha256(workspace_id, items):
                raise ValueError("reviewed manifest hash does not match this workspace")
            row = journal.prepare(items, idempotency_key=idempotency_key, manifest_sha256=digest_manifest(items), actor=ctx.actor_id)
            return {**row, "workspace_id": workspace_id, "manifest_sha256": manifest_sha256,
                    "proposal_hash": _scoped_hash(workspace_id, row["import_id"], row["proposal_hash"])}

    async def inspect(self, token, workspace_id, import_id):
        """Return a sealed review view; never leak another zone, staged data or the approval credential."""
        async with self._operation(token, workspace_id, _APPROVE) as (_, _, journal):
            row = journal.get(import_id)
            if row is None:
                raise ValueError("unknown proposal")
            result = {key: row[key] for key in ("import_id", "state", "items") if key in row}
            result.update(workspace_id=workspace_id,
                          proposal_hash=_scoped_hash(workspace_id, import_id, row["proposal_hash"]))
            return result

    async def approve(self, token, workspace_id, import_id, *, proposal_hash, reason):
        async with self._operation(token, workspace_id, _APPROVE) as (ctx, _, journal):
            row = journal.get(import_id)
            if row is None:
                raise ValueError("unknown proposal")
            sealed = row["proposal_hash"]
            expected = _scoped_hash(workspace_id, import_id, sealed)
            if not isinstance(proposal_hash, str) or not _HASH.fullmatch(proposal_hash) or not hmac.compare_digest(expected, proposal_hash):
                raise ValueError("review hash does not match sealed workspace proposal")
            return {**journal.approve(import_id, proposal_hash=sealed, reason=reason, actor=ctx.actor_id), "workspace_id": workspace_id}

    async def commit(self, token, workspace_id, import_id, *, approval_id):
        async with self._operation(token, workspace_id, _IMPORT) as (ctx, inst, journal):
            sealed = journal.get(import_id)
            if sealed and sealed["state"] == "approved":
                items = journal.review_items(import_id)
                self._check_scope(inst.definition, items)
                _screen_duplicates(inst, items)
            row = await journal.commit(import_id, approval_id=approval_id, actor=ctx.actor_id, refresh=inst.refresh)
            return {**row, "workspace_id": workspace_id}

    async def verify(self, token, workspace_id, import_id):
        async with self._operation(token, workspace_id, _IMPORT) as (_, _, journal):
            return {**journal.verify(import_id), "workspace_id": workspace_id}

    async def revert(self, token, workspace_id, import_id, *, commit_id, reason):
        async with self._operation(token, workspace_id, _REVERT) as (ctx, inst, journal):
            row = await journal.revert(import_id, commit_id=commit_id, actor=ctx.actor_id, reason=reason, refresh=inst.refresh)
            return {**row, "workspace_id": workspace_id}

    async def search(self, token, workspace_id, query, *, limit=5):
        context = self._context(token, workspace_id, _READ)
        async with self._registry.lease(context, _READ) as inst:
            return await inst.search(query, limit=limit)

    async def load(self, token, workspace_id, path):
        context = self._context(token, workspace_id, _READ)
        async with self._registry.lease(context, _READ) as inst:
            return await inst.load(path)

    async def close(self):
        await self._registry.close()
