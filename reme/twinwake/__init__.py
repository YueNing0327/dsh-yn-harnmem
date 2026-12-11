"""Application-owned configuration for the optional TwinWake search stage."""

from dataclasses import dataclass
from datetime import datetime
from os import getenv
from pathlib import Path
from typing import Callable

_CONFIG = "__twinwake_search"


def enabled() -> bool:
    return getenv("REME_TWINWAKE") == "1"


@dataclass(frozen=True)
class Visibility:
    """A trusted historical query boundary supplied by the Application owner."""

    now: datetime
    cutoff_turn: int | None = None
    paths: frozenset[str] | None = None
    profile: str = "short"

    def __post_init__(self):
        if self.now.utcoffset() is None:
            raise ValueError("TwinWake visibility time must have a timezone")
        if self.cutoff_turn is not None and (type(self.cutoff_turn) is not int or self.cutoff_turn < 0):
            raise ValueError("TwinWake cutoff_turn must be a nonnegative integer")
        if self.profile not in {"short", "long"}:
            raise ValueError("TwinWake profile must be short or long")
        if self.paths is not None:
            object.__setattr__(self, "paths", frozenset(self.paths))


@dataclass(frozen=True)
class ModelSelection:
    """A selector answer plus safe accounting fields from the authorized gateway."""

    value: str | dict | None
    response_id: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    cost: float | None = None


@dataclass(frozen=True)
class Settings:
    select: Callable | None = None
    ledger: Path | None = None
    visibility: Visibility | None = None
    model_kind: str = "configured"


def configure(app, *, select=None, ledger=None, visibility=None, model_kind="injected") -> None:
    """Set application-local hooks before serving. Requests cannot set these hooks."""
    if select is not None and not callable(select):
        raise TypeError("TwinWake select must be callable")
    if visibility is not None and not isinstance(visibility, Visibility):
        raise TypeError("TwinWake visibility must be a Visibility")
    if model_kind not in {"injected", "gateway", "substitute"}:
        raise ValueError("Invalid TwinWake model_kind")
    app.context.metadata[_CONFIG] = Settings(
        select, Path(ledger) if ledger is not None else None, visibility,
        model_kind if select is not None else "configured",
    )


def settings_for(app_context) -> Settings:
    return app_context.metadata.get(_CONFIG, Settings()) if app_context is not None else Settings()
