"""Run and stage states, and the transitions the database allows."""

from enum import StrEnum

from app import models


class RunStatus(StrEnum):
    QUEUED = "queued"
    PROCESSING = "processing"
    READY_FOR_REVIEW = "ready_for_review"
    FAILED = "failed"
    CANCELED = "canceled"


class StageStatus(StrEnum):
    PENDING = "pending"
    PROCESSING = "processing"
    COMPLETED = "completed"
    FAILED = "failed"


# Pipeline order. Each stage may hand a small JSON ``output`` to the next ones.
STAGE_NAMES = ("parsing", "extraction", "validation")

RUN_TRANSITIONS: dict[RunStatus, frozenset[RunStatus]] = {
    # A worker claims it, or it is stopped before starting.
    RunStatus.QUEUED: frozenset({RunStatus.PROCESSING, RunStatus.FAILED, RunStatus.CANCELED}),
    # Back to queued for a retry or crash recovery; otherwise a final state.
    RunStatus.PROCESSING: frozenset(
        {RunStatus.QUEUED, RunStatus.READY_FOR_REVIEW, RunStatus.FAILED, RunStatus.CANCELED}
    ),
    # Final. Reviewers work on a ready run; they never move it back.
    RunStatus.READY_FOR_REVIEW: frozenset(),
    RunStatus.FAILED: frozenset(),
    RunStatus.CANCELED: frozenset(),
}

assert {s.value for s in RunStatus} == set(models.RUN_STATUSES)  # noqa: S101
assert {s.value for s in StageStatus} == set(models.STAGE_STATUSES)  # noqa: S101


class InvalidTransitionError(Exception):
    pass


def check_transition(current: RunStatus, new: RunStatus) -> None:
    if new not in RUN_TRANSITIONS[current]:
        raise InvalidTransitionError(f"run cannot move from {current} to {new}")
