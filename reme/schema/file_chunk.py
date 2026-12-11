"""File chunk — an embedding node tied to a line range in a file."""

import json
from collections import Counter

from pydantic import Field

from .emb_node import EmbNode


class FileChunk(EmbNode):
    """A chunk of a file with positional info and per-stage retrieval scores."""

    path: str = Field(default="", description="Path relative to the workspace")
    start_line: int = Field(default=0, description="Inclusive start line (1-based)")
    end_line: int = Field(default=0, description="Inclusive end line (1-based)")
    scores: dict[str, float] = Field(default_factory=dict, description="Retrieval scores keyed by stage")

    @property
    def score(self) -> float:
        """Final aggregated score; 0.0 if not yet computed."""
        return self.scores.get("score", 0.0)

    @staticmethod
    def content_id(path: str, occurrence: int, text: str) -> str:
        """Hash the path, same-text occurrence and text as unambiguous fields."""
        from ..utils.hashing import hash_text

        from ..utils.files.paths import canonical_index_path

        payload = json.dumps([canonical_index_path(path), occurrence, text], ensure_ascii=False, separators=(",", ":"))
        return hash_text(payload)

    def set_hash_id(self, occurrence: int = 0):
        self.id = self.content_id(self.path, occurrence, self.text)
        return self

    @classmethod
    def assign_content_ids(cls, chunks: list["FileChunk"]) -> None:
        """Number repeated text within each file, independently of other text."""
        occurrences: Counter[tuple[str, str]] = Counter()
        for chunk in chunks:
            key = (chunk.path, chunk.text)
            chunk.set_hash_id(occurrences[key])
            occurrences[key] += 1
