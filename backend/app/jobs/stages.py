"""The contract between the job system and the pipeline stages.

Parsing, extraction and validation each register one handler with
``register_stage``. The job system owns everything else: claiming, retries,
timeouts, progress and persistence. A handler must be safe to run twice for the
same run (it can be retried or re-delivered), so it should write artifacts under
keys derived from the run id and must not mutate review data.

Failures are reported by raising:

* ``TransientStageError``: worth retrying (network blip, upstream 5xx, timeout).
* ``PermanentStageError``: retrying cannot help (unreadable PDF, invalid schema).

The ``code`` and ``message`` of both are stored and shown to users, so they must
never contain document text, credentials, hostnames or other raw exception text.
Any other exception is treated as transient with a generic message.
"""

import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any


class StageError(Exception):
    retryable: bool = False

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


class TransientStageError(StageError):
    retryable = True


class PermanentStageError(StageError):
    retryable = False


@dataclass(frozen=True)
class FieldResultData:
    field_key: str
    value: Any
    confidence: Decimal | None = None
    evidence: dict[str, Any] | None = None


@dataclass(frozen=True)
class StageContext:
    run_id: uuid.UUID
    workspace_id: uuid.UUID
    document_version_id: uuid.UUID
    schema_version_id: uuid.UUID
    stage: str
    attempt: int
    # ``output`` of every stage completed earlier in this run, by stage name.
    previous_outputs: dict[str, dict[str, Any]]


@dataclass(frozen=True)
class StageOutput:
    # Small JSON for later stages, e.g. object keys. Not file contents.
    data: dict[str, Any] = field(default_factory=dict)
    # Stored with the stage in the same transaction. Re-delivery cannot duplicate
    # them: (run_id, field_key) is unique and existing rows win.
    field_results: list[FieldResultData] = field(default_factory=list)


StageHandler = Callable[[StageContext], StageOutput]

_HANDLERS: dict[str, StageHandler] = {}


def register_stage(name: str) -> Callable[[StageHandler], StageHandler]:
    def decorator(handler: StageHandler) -> StageHandler:
        _HANDLERS[name] = handler
        return handler

    return decorator


def get_handlers() -> dict[str, StageHandler]:
    return _HANDLERS
