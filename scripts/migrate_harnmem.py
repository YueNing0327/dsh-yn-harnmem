"""Import an explicitly selected HARNMEM dry-run batch through the workspace gateway."""

import argparse
import asyncio
import hashlib
import json
import re
import stat
import sys
import time
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

import yaml


MAX_BATCH = 20
NOTE_ID = re.compile(r"mem_[0-9A-HJKMNP-TV-Z]{20}\Z")
LEGACY_ID = re.compile(r"[a-z0-9][a-z0-9-]*\Z")
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
FRONTMATTER = re.compile(r"\A---\n(.*?)^---[ \t]*(?:\n|\Z)(.*)\Z", re.S | re.M)


class BatchError(ValueError):
    """A selected batch or requested operation is unsafe."""


def require(condition, message):
    if not condition:
        raise BatchError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def selected_entries(manifest, ids):
    require(1 <= len(ids) <= MAX_BATCH, "select exactly 1–20 IDs; split larger selections explicitly")
    require(all(NOTE_ID.fullmatch(i) for i in ids) and len(set(ids)) == len(ids), "invalid or duplicate selected ID")
    require(manifest.get("mode") == "dry_run_only" and isinstance(manifest.get("entries"), list), "invalid dry-run")
    matches = {}
    for entry in manifest["entries"]:
        if entry.get("source_id") in ids:
            key = entry["source_id"]
            require(key not in matches and entry.get("outcome") == "would_write", "ambiguous or ineligible selected ID")
            matches[key] = entry
    require(len(matches) == len(ids), "selected ID missing from dry-run")
    return [matches[i] for i in sorted(ids)]


def source_layout(entry):
    """Validate literal slash paths before using any manifest-supplied string in file I/O."""
    note = entry["source_id"] + ".md"
    scope = entry.get("target_scope")
    legacy = entry["target_workspace_id"]
    if scope == "shared" and legacy is None:
        expected = f"shared/{note}"
    else:
        require(isinstance(legacy, str) and LEGACY_ID.fullmatch(legacy), "invalid legacy workspace")
        require(scope in ("project", "workspace_user"), "invalid scope")
        area = f"projects/{legacy}" if scope == "project" else "user"
        expected = f"ws/{legacy}/memories/{area}/{note}"
    require(entry.get("source_path") == expected, "source path/ID/scope mismatch")
    return PurePosixPath(expected), scope, legacy


def source_file(root, relative):
    path = root
    for part in relative.parts:
        path = path / part
        info = path.lstat()
        reparse = getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        require(not stat.S_ISLNK(info.st_mode) and not reparse, "linked source not permitted")
    require(stat.S_ISREG(info.st_mode) and path.resolve(strict=True).is_relative_to(root), "not a source file")
    return path


def parse_markdown(text):
    match = FRONTMATTER.fullmatch(text)
    require(match, "missing HARNMEM frontmatter")
    try:
        metadata = yaml.safe_load(match[1])
    except yaml.YAMLError:
        raise BatchError("invalid HARNMEM frontmatter") from None
    require(isinstance(metadata, dict), "frontmatter is not a mapping")
    return metadata, match[2]


def check_eligibility(meta, body, entry, scope, legacy, now_ms):
    require(meta.get("id") == entry["source_id"], "source ID mismatch")
    require(type(meta.get("schema")) is int and meta["schema"] in (1, 2), "unsupported source schema")
    require(meta.get("status") == "active" and meta.get("sensitive") is False, "inactive or sensitive source")
    scopes = {"shared": ("shared", "user"), "project": ("project",), "workspace_user": ("user",)}
    require(meta.get("scope") in scopes[scope], "source metadata scope mismatch")
    if scope == "project" or meta.get("project") is not None:
        require(meta.get("project") == legacy, "source metadata project mismatch")
    for field in ("created", "updated", "valid_from", "valid_to", "observed_at"):
        value = meta.get(field)
        require(value is None or (type(value) is int and value >= 0), "invalid source timestamp")
    require(meta.get("valid_from") is None or meta["valid_from"] <= now_ms, "source not yet valid")
    require(meta.get("valid_to") is None or now_ms < meta["valid_to"], "source expired")
    require(body.strip() and isinstance(meta.get("title"), str) and meta["title"].strip()
            and isinstance(meta.get("description"), str), "invalid title, description or body")


def note_document(old_metadata, body, relative, scope, project_id):
    """Byte-compatible with the reviewed inventory's UTF-8/LF, ordered YAML encoding."""
    metadata = {
        "name": old_metadata["title"],
        "description": old_metadata["description"],
        "tags": old_metadata.get("tags", []),
        "migration_source": "harnmem",
        "harnmem_id": old_metadata["id"],
        "harnmem_scope": scope,
        "harnmem_workspace_id": project_id,
        "harnmem_source_path": relative.as_posix(),
        "harnmem_body_sha256": digest(body.encode("utf-8")),
        "harnmem": old_metadata,
    }
    header = yaml.safe_dump(metadata, allow_unicode=True, sort_keys=False)
    return f"---\n{header}---\n{body}".encode("utf-8")


@dataclass(frozen=True)
class Note:
    path: str
    content: bytes
    source_sha256: str


def load_batch(manifest_path, source, ids, workspace, *, now_ms=None):
    source = source.resolve(strict=True)
    entries = selected_entries(read_json(manifest_path), ids)
    now_ms = time.time_ns() // 1_000_000 if now_ms is None else now_ms
    projects = None
    notes = []
    for entry in entries:
        relative, scope, legacy = source_layout(entry)
        if scope == "shared":
            require(workspace.kind == "shared" and workspace.workspace_id == "legacy-shared", "wrong shared workspace")
        else:
            mapped = workspace.kind == "workspace" and legacy in workspace.legacy_workspace_ids
            require(mapped, "wrong private workspace")
            if projects is None:
                catalog = read_json(source_file(source, PurePosixPath("projects.json")))
                records = [p["id"] for p in catalog["projects"].values()]
                projects = set(records)
                require(all(LEGACY_ID.fullmatch(p) for p in projects) and len(projects) == len(records),
                        "invalid source project catalog")
            require(legacy in projects, "legacy workspace missing from source catalog")
        raw = source_file(source, relative).read_bytes()
        source_hash = digest(raw)
        require(source_hash == entry.get("source_file_sha256"), "source file hash mismatch")
        text = raw.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
        meta, body = parse_markdown(text)
        check_eligibility(meta, body, entry, scope, legacy, now_ms)
        require(digest(body.encode("utf-8")) == entry.get("body_sha256"), "body hash mismatch")
        doc = note_document(meta, body, relative, scope, legacy)
        require(digest(doc) == entry.get("document_sha256"), "document hash mismatch")
        size = entry.get("document_bytes")
        require(type(size) is int and len(doc) == size, "document size mismatch")
        notes.append(Note(f"digest/harnmem/{scope}/{relative.name}", doc, source_hash))
    return notes


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="action", required=True)
    for action in ("preview", "prepare", "approve-commit", "verify", "revert"):
        cmd = sub.add_parser(action)
        cmd.add_argument("--policy", required=True, type=Path, help="trusted gateway policy file")
        cmd.add_argument("--token-file", required=True, type=Path, help="private token file (not a token value)")
        cmd.add_argument("--workspace", required=True, help="registered workspace ID, never a directory")
        if action in ("preview", "prepare"):
            cmd.add_argument("--manifest", required=True, type=Path, help="reviewed old dry-run JSON")
            cmd.add_argument("--source", "--backup", required=True, type=Path, help="explicit HARNMEM/backup root")
            cmd.add_argument("--id", dest="ids", required=True, action="append", help="exact note ID (repeat up to 20)")
        else:
            cmd.add_argument("--import-id", required=True)
        if action == "prepare":
            cmd.add_argument("--manifest-sha256", required=True, help="workspace-scoped digest from reviewed preview")
            cmd.add_argument("--idempotency-key", required=True)
        if action == "approve-commit":
            cmd.add_argument("--proposal-hash", required=True, help="independently reviewed scoped hash from prepare")
        if action == "revert":
            cmd.add_argument("--commit-id", required=True)
        if action in ("approve-commit", "revert"):
            cmd.add_argument("--reason", required=True)
    return cli


async def execute(args):
    from reme.core.workspace_gateway import WorkspaceGateway, scoped_manifest_sha256
    from reme.core.workspace_imports import ImportItem

    token = args.token_file.read_text(encoding="utf-8").strip()
    require(token and len(token.splitlines()) == 1, "invalid token file")
    ws = args.workspace
    gw = WorkspaceGateway.from_file(args.policy)
    try:
        workspace = next((w for w in gw.workspaces if w.workspace_id == ws), None)
        require(workspace is not None, "workspace not registered")
        result = {"workspace_id": ws}
        if args.action in ("preview", "prepare"):
            notes = load_batch(args.manifest, args.source, args.ids, workspace)
            items = [ImportItem(path=n.path, content=n.content, source_sha256=n.source_sha256) for n in notes]
            scoped = scoped_manifest_sha256(ws, items)
            result.update(manifest_sha256=scoped, count=len(items))
            if args.action == "preview":
                result.update(await gw.preview(token, ws, items))
            else:
                require(scoped == args.manifest_sha256, "reviewed scoped manifest hash mismatch")
                receipt = await gw.prepare(token, ws, items, idempotency_key=args.idempotency_key, manifest_sha256=scoped)
                result.update(receipt)
        elif args.action == "approve-commit":
            require(SHA256.fullmatch(args.proposal_hash) and args.reason.strip(), "invalid reviewed proposal or reason")
            approval = await gw.approve(token, ws, args.import_id, proposal_hash=args.proposal_hash, reason=args.reason)
            result.update(await gw.commit(token, ws, args.import_id, approval_id=approval["approval_id"]))
        elif args.action == "verify":
            result.update(await gw.verify(token, ws, args.import_id))
        elif args.action == "revert":
            require(args.reason.strip(), "revert reason required")
            result.update(await gw.revert(token, ws, args.import_id, commit_id=args.commit_id, reason=args.reason))
        return result
    finally:
        await gw.close()


def main():
    args = parser().parse_args()
    try:
        result = asyncio.run(execute(args))
    except BatchError as exc:
        sys.exit(str(exc))
    except Exception as exc:  # Untrusted parser/gateway diagnostics can contain source material.
        sys.exit(f"operation failed ({type(exc).__name__}); check policy, inputs and gateway audit")
    print(json.dumps(result, ensure_ascii=True))
    if args.action == "verify" and not (result["files"] and all(f.get("matches") is True for f in result["files"])):
        sys.exit(1)


if __name__ == "__main__":
    main()
