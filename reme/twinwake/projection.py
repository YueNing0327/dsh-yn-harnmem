"""Project indexed chunks into literal evidence with only supported provenance."""

import json
from dataclasses import dataclass
from datetime import datetime
from pathlib import PureWindowsPath

from ..utils.files.paths import canonical_index_path
from ..steps.index._source_format import is_session_path

@dataclass(frozen=True)
class Evidence:
    chunk: object
    source: dict
    body: str
    first_time: datetime | None
    last_time: datetime | None


def _clock(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
        return parsed if parsed.utcoffset() is not None else None
    except ValueError:
        return None


def _raw(chunk):
    trail = chunk.metadata.get("section_path")
    if isinstance(trail, (tuple, list)) and all(isinstance(part, str) for part in trail):
        return chunk.text.removeprefix(" / ".join(trail) + "\n\n")
    return chunk.text


def _utterance(text, speaker=None):
    return dict(text=text, speaker=speaker)


def _valid_path(path):
    return path and not PureWindowsPath(path).anchor and not path.startswith("~") and all(
        part not in {"", ".", ".."} for part in path.split("/")
    ) and not any(ord(char) < 32 for char in path)


def _transcript(raw):
    result = []
    display = []
    times = []
    unknown = False
    for line in raw.split("\n"):
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
            if not isinstance(msg, dict):
                raise ValueError
        except ValueError:
            unknown = True
            result.append(_utterance(line))
            display.append(line)
            continue
        stamp = _clock(msg.get("created_at"))
        if stamp is None:
            unknown = True
        else:
            times.append(stamp)
        role = msg.get("role")
        if role not in ("user", "assistant", "system"):
            role = None
        content = msg.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            text = "\n".join(block["text"] for block in content if isinstance(block, dict)
                             and block.get("type") == "text" and isinstance(block.get("text"), str))
        else:
            text = ""
        if text.strip():
            result.append(_utterance(text, role))
            label = " @ ".join(part for part in (role, stamp.isoformat() if stamp else None) if part)
            display.append(f"[{label}] {text}" if label else text)
    return result, "\n".join(display), min(times, default=None) if not unknown else None, max(times, default=None)


def project(chunks, *, session_dir, visibility, now):
    """Project one indexed generation. A historical allowlist attests to undated notes."""
    allowed = visibility.paths if visibility else None
    cutoff = visibility.cutoff_turn if visibility else None
    scoped = []
    for chunk in chunks:
        path = canonical_index_path(chunk.path)
        if (not _valid_path(path) or (allowed is not None and path not in allowed)
                or not 0 < chunk.start_line <= chunk.end_line):
            continue
        raw = _raw(chunk)
        if raw.strip():
            scoped.append((chunk, path, raw))
    evidence = {}
    for chunk, path, raw in scoped:
        start_time = end_time = None
        body = raw
        if is_session_path(path, session_dir):
            utterances, body, start_time, end_time = _transcript(raw)
        else:
            utterances = [_utterance(raw)]
        if not any(entry["text"].strip() for entry in utterances):
            continue
        if end_time is not None and end_time > now:
            continue
        if visibility and allowed is None and (start_time is None or cutoff is not None):
            continue
        # A transcript chunk can contain multiple timestamps. Do not turn its latest
        # timestamp into the timestamp of every utterance or fabricate a turn ID.
        source = dict(source_id=chunk.id, path=path, start_line=chunk.start_line, end_line=chunk.end_line,
                      turn=None, time=start_time.isoformat() if start_time is not None and start_time == end_time else None,
                      utterances=utterances)
        evidence[chunk.id] = Evidence(chunk, source, body, start_time, end_time)
    return evidence


def chronological(evidence):
    return [entry.source for entry in sorted(evidence.values(), key=lambda entry: (
        entry.source["turn"] is None, entry.source["turn"] or 0,
        entry.first_time.timestamp() if entry.first_time else float("inf"),
        entry.source["path"], entry.source["start_line"], entry.chunk.id,
    ))]
