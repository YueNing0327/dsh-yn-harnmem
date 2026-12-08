"""Operator-only administration of a local managed memory journal."""

import argparse
import ctypes
import difflib
import json
import os
from pathlib import Path

from .local import LocalMemoryStorage, _content


def operator_identity():
    """Read the process identity from the OS, independent of CLI input and environment."""
    if os.name == "nt":
        name = ctypes.create_unicode_buffer(256)
        size = ctypes.c_ulong(len(name))
        if not ctypes.windll.advapi32.GetUserNameW(name, ctypes.byref(size)):
            raise OSError("cannot determine the Windows token user")
        return name.value
    import pwd

    return f"{pwd.getpwuid(os.geteuid()).pw_name} ({os.geteuid()})"


class LocalOperatorPolicy:
    """Use the local process principal and the workspace's filesystem permissions."""

    def authorize(self, actor, action):
        if actor != operator_identity():
            raise PermissionError(f"local operator token required for {action}")


def _display(record, *, detail=False):
    data = {key: value for key, value in record.items() if key not in ("before", "after", "prepared", "operation_id")}
    data["path"] = record["after"]["path"]
    if detail:
        before, after = (_content(record[key]) or b"" for key in ("before", "after"))

        def lines(content):
            encoding = "utf-16" if content.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
            return content.decode(encoding, errors="replace").splitlines(keepends=True)

        data["before_version"] = record["before"]["version"]
        data["diff"] = "".join(difflib.unified_diff(lines(before), lines(after), fromfile="before", tofile="after"))
    return data


def manage_memory(argv=None):
    parser = argparse.ArgumentParser(prog="reme managed-memory")
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--digest-dir", default="digest")
    parser.add_argument("--metadata-dir", default="metadata")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list").add_argument("--status")
    commands.add_parser("show").add_argument("proposal_id")
    for operation in ("approve", "reject"):
        command = commands.add_parser(operation)
        command.add_argument("proposal_id")
        command.add_argument("--hash", required=True, dest="proposal_hash")
        command.add_argument("--reason", required=True)
    undo = commands.add_parser("undo")
    undo.add_argument("commit_id")
    undo.add_argument("--reason", required=True)
    args = parser.parse_args(argv)

    try:
        actor = operator_identity()
        storage = LocalMemoryStorage(
            args.workspace, digest_dir=args.digest_dir, metadata_dir=args.metadata_dir, policy=LocalOperatorPolicy(),
            create=False,
        )
        if args.command == "list":
            output = [_display(record) for record in storage.list_proposals(args.status, actor=actor)]
        elif args.command == "show":
            output = _display(storage.get_proposal(args.proposal_id, actor=actor), detail=True)
        elif args.command == "undo":
            output = storage.revert(args.commit_id, actor=actor, reason=args.reason)
        else:
            decision = storage.decide(
                args.proposal_id,
                proposal_hash=args.proposal_hash,
                decision=args.command,
                actor=actor,
                reason=args.reason,
            )
            output = (
                storage.commit(args.proposal_id, approval_id=decision["id"]) if args.command == "approve" else decision
            )
    except (OSError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")
    print(json.dumps(output, ensure_ascii=True, indent=2))
