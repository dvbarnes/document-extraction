"""Run one extraction run through its stages. Independent of Celery."""

import logging
import uuid
from enum import StrEnum

from celery.exceptions import SoftTimeLimitExceeded
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings
from app.jobs import service
from app.jobs.service import CompletionResult, Sender
from app.jobs.stages import (
    PermanentStageError,
    StageContext,
    StageError,
    StageHandler,
    TransientStageError,
)

logger = logging.getLogger(__name__)


class ProcessOutcome(StrEnum):
    SKIPPED = "skipped"  # not queued, or not due yet: nothing to do
    READY_FOR_REVIEW = "ready_for_review"
    RETRY_SCHEDULED = "retry_scheduled"
    FAILED = "failed"
    CLAIM_LOST = "claim_lost"


def _classify(error: Exception) -> StageError:
    """Turn anything a handler raises into a stored, user-safe error."""
    if isinstance(error, StageError):
        return error
    if isinstance(error, SoftTimeLimitExceeded):
        return TransientStageError("stage_timeout", "The stage took too long and was stopped.")
    # Raw exception text can contain document content or credentials: log only
    # the type, store a generic message.
    return TransientStageError("unexpected_error", "An unexpected error occurred in this stage.")


def process_run(
    sessions: sessionmaker[Session],
    settings: Settings,
    run_id: uuid.UUID,
    handlers: dict[str, StageHandler],
    send: Sender,
) -> ProcessOutcome:
    """Process ``run_id`` until it is ready for review, fails, or must retry.

    Safe to call any number of times for the same run, from any number of
    workers: only the call that wins ``claim_run`` does work.
    """
    with sessions() as session:
        claim = service.claim_run(session, run_id, settings)
    if claim is None:
        return ProcessOutcome.SKIPPED

    while True:
        with sessions() as session:
            stage = service.begin_next_stage(session, claim, settings)
        if stage is None:
            return ProcessOutcome.CLAIM_LOST

        handler = handlers.get(stage.name)
        try:
            if handler is None:
                raise PermanentStageError(
                    "stage_not_implemented", f"No handler is registered for the {stage.name} stage."
                )
            output = handler(
                StageContext(
                    run_id=claim.run_id,
                    workspace_id=claim.workspace_id,
                    document_version_id=claim.document_version_id,
                    schema_version_id=claim.schema_version_id,
                    stage=stage.name,
                    attempt=stage.attempt,
                    previous_outputs=stage.previous_outputs,
                )
            )
        except Exception as error:  # noqa: BLE001 - every failure is recorded in the database
            stage_error = _classify(error)
            if not isinstance(stage_error, PermanentStageError | TransientStageError):
                stage_error = TransientStageError(stage_error.code, stage_error.message)
            logger.warning(
                "stage failed run=%s stage=%s attempt=%s code=%s",
                run_id,
                stage.name,
                stage.attempt,
                stage_error.code,
            )
            with sessions() as session:
                failure = service.fail_stage(session, claim, stage, stage_error, settings)
            if failure.stale:
                return ProcessOutcome.CLAIM_LOST
            if failure.retry:
                with sessions() as session:
                    service.dispatch_runs(
                        session, settings, send, run_ids=[run_id], countdown=failure.countdown
                    )
                return ProcessOutcome.RETRY_SCHEDULED
            return ProcessOutcome.FAILED

        with sessions() as session:
            result = service.complete_stage(session, claim, stage, output, settings)
        if result is CompletionResult.STALE:
            return ProcessOutcome.CLAIM_LOST
        if result is CompletionResult.RUN_DONE:
            return ProcessOutcome.READY_FOR_REVIEW
