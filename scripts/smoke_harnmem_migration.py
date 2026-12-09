"""Exercise a real three-scope sample in disposable roots; no production policy is accepted.

Run from the checkout with: python -m scripts.smoke_harnmem_migration --help
"""

import argparse
import asyncio
import contextlib
import json
import os
import secrets
import sys
import tempfile
from collections import defaultdict
from pathlib import Path
from types import SimpleNamespace

from scripts import migrate_harnmem as migration


def choose(manifest, legacy):
    """Deterministically select ONE explicitly requested legacy's private samples and one shared sample."""
    by_scope = {}
    for entry in manifest["entries"]:
        scope = entry.get("target_scope")
        if entry.get("outcome") != "would_write" or scope not in ("project", "workspace_user", "shared"):
            continue
        if entry.get("target_workspace_id") != (None if scope == "shared" else legacy):
            continue
        by_scope.setdefault(scope, entry["source_id"])
    migration.require(len(by_scope) == 3, "need one would_write entry per scope for selected legacy workspace")
    return list(by_scope.values())


async def exercise(temp, source, manifest_path, ids):
    manifest = migration.read_json(manifest_path)
    groups = defaultdict(list)
    definitions = {}
    scopes = set()
    for entry in migration.selected_entries(manifest, ids):
        _, scope, legacy = migration.source_layout(entry)
        wid = "legacy-shared" if scope == "shared" else f"sample-{legacy}"
        definitions[wid] = {
            "workspace_id": wid,
            "kind": "shared" if scope == "shared" else "workspace",
            "legacy_workspace_ids": [] if scope == "shared" else [legacy],
            "root": str(temp / wid),
        }
        groups[wid].append(entry["source_id"])
        scopes.add(scope)
    migration.require(len(scopes) == 3, "smoke must cover all three scopes")
    # No caller-controlled destination, policy, token, or idempotency key in this harness.
    policy_path, token_path = temp / "policy.json", temp / "token"
    token = secrets.token_urlsafe(32)
    token_path.write_text(token, encoding="utf-8")
    token_path.chmod(0o600)
    policy_path.write_text(json.dumps({
        "workspaces": list(definitions.values()),
        "administrators": [{"actor_id": "smoke-operator", "token_sha256": migration.digest(token.encode()),
                            "workspaces": list(groups), "capabilities": ["memory:import", "memory:import_approve",
                                                                       "memory:import_revert"]}],
    }), encoding="utf-8")
    rounds = []
    for wid, selection in groups.items():
        ws = SimpleNamespace(**definitions[wid])
        local_root = Path(ws.root)
        local_root.mkdir(exist_ok=True)
        expected = {n.path: migration.digest(n.content) for n in migration.load_batch(manifest_path, source, selection, ws)}
        common = ["--workspace", wid, "--policy", str(policy_path), "--token-file", str(token_path)]
        selected = ["--manifest", str(manifest_path), "--source", str(source)]
        for note_id in selection:
            selected.extend(["--id", note_id])

        async def run(action, *args):
            return await migration.execute(migration.parser().parse_args([action, *common, *args]))

        preview = await run("preview", *selected)
        scoped = preview["manifest_sha256"]
        async def fresh_commit(outcome):
            proposal = await run("prepare", *selected, "--idempotency-key", secrets.token_hex(16),
                                 "--manifest-sha256", scoped)
            batch = ["--import-id", proposal["import_id"]]
            receipt = await run("approve-commit", *batch, "--proposal-hash", proposal["proposal_hash"],
                                "--reason", "temporary-root smoke exercise")
            verified = await run("verify", *batch)
            files = receipt["files"]
            migration.require(len(files) == len(expected) and all(f["outcome"] == outcome for f in files),
                              "unexpected file outcomes in temporary root")
            migration.require({f["path"]: f["sha256"] for f in files} == expected, "receipt mismatch")
            migration.require({f["path"]: f["matches"] for f in verified["files"]} == dict.fromkeys(expected, True),
                              "gateway verify mismatch")
            return batch + ["--commit-id", receipt["commit_id"]], proposal["proposal_hash"]

        def disk_matches():
            return all(migration.digest((local_root / key).read_bytes()) == value for key, value in expected.items())

        for replay in (0, 1):
            owner, proposal_hash = await fresh_commit("created")
            migration.require(disk_matches(), "on-disk committed bytes differ")
            if replay:
                duplicate, _ = await fresh_commit("already_present")
                await run("revert", *duplicate, "--reason", "revert non-owning duplicate")
                migration.require(disk_matches(), "duplicate revert changed owned documents")
            await run("revert", *owner, "--reason", "temporary-root restore")
            migration.require(not any(os.path.lexists(local_root / p) for p in expected), "on-disk revert left a target")
            rounds.append({"replay": replay, "count": len(expected), "manifest_sha256": scoped,
                           "proposal_hash": proposal_hash, "verified": len(expected), "reverted": len(expected),
                           "already_present": len(expected) if replay else 0})
    return {"selected": len(ids), "scopes": len(scopes), "workspaces": len(groups), "rounds": rounds}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--source", "--backup", type=Path, required=True)
    cli.add_argument("--manifest", type=Path, required=True)
    sample = cli.add_mutually_exclusive_group(required=True)
    sample.add_argument("--id", dest="ids", action="append", help="exact ID (repeat; 1–20 total, cover all scopes)")
    sample.add_argument("--sample-legacy", help="exercise exactly 3 records, one per scope for this legacy project")
    args = cli.parse_args()
    try:
        ids = args.ids or choose(migration.read_json(args.manifest), args.sample_legacy)
        # Suppress third-party startup/log output, which is not part of the smoke report.
        with tempfile.TemporaryDirectory(prefix=".harnmem-smoke-", dir=Path(__file__).resolve().parents[1]) as temp:
            with open(os.devnull, "w", encoding="utf-8") as quiet:
                with contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
                    result = asyncio.run(exercise(Path(temp), args.source, args.manifest, ids))
        print(json.dumps(result, ensure_ascii=True))
    except migration.BatchError as exc:
        sys.exit(str(exc))
    except Exception as exc:
        sys.exit(f"smoke failed ({type(exc).__name__})")


if __name__ == "__main__":
    main()
