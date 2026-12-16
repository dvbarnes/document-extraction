"""Database operations that drive a run through its stages.

Every function opens its own transaction (``with session.begin()``), so pass a
session with no transaction in progress. Each state change is a single
conditional ``UPDATE ... WHERE status = <expected>``: PostgreSQL decides who wins
when two workers race, and the loser gets a no-op result instead of an error.

A worker proves it still owns a run with its ``claim_generation``. Crash
recovery or a retry bumps the generation, so a slow or zombie worker can never
complete, fail or overwrite anything after losing its claim.
"""

import base64
import logging
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import StrEnum
from typing import Any

from sqlalchemy import ColumnElement, func, insert, or_, select, tuple_, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session, aliased

from app.config import Settings
from app.jobs.stages import StageError, StageOutput
from app.jobs.states import STAGE_NAMES, RunStatus, StageStatus, check_transition
from app.models import (
    AuditEvent,
    Document,
    DocumentVersion,
    ExtractionRun,
    ExtractionSchemaVersion,
    FieldResult,
    RunStage,
)
from app.uploads.service import require_role

logger = logging.getLogger(__name__)

# Sends one run id to the queue. ``countdown`` is a delay in seconds.
Sender = Callable[[uuid.UUID, int], None]

RECOVERY_BATCH_SIZE = 100


class ReferenceNotFoundError(Exception):
    """The document version or schema version does not exist in the workspace."""


class IdempotencyConflictError(Exception):
    """The idempotency key was already used for a different request."""


@dataclass(frozen=True)
class CreatedRun:
    run: ExtractionRun
    created: bool


@dataclass(frozen=True)
class RunClaim:
    run_id: uuid.UUID
    workspace_id: uuid.UUID
    document_version_id: uuid.UUID
    schema_version_id: uuid.UUID
    generation: int


@dataclass(frozen=True)
class StageClaim:
    stage_id: uuid.UUID
    name: str
    attempt: int
    previous_outputs: dict[str, dict[str, Any]]


class CompletionResult(StrEnum):
    STAGE_DONE = "stage_done"
    RUN_DONE = "run_done"
    STALE = "stale"  # the claim was lost; nothing was changed


@dataclass(frozen=True)
class FailureResult:
    stale: bool = False
    retry: bool = False
    countdown: int = 0


@dataclass(frozen=True)
class RecoveryReport:
    requeued: int = 0
    failed: int = 0


def _lease(settings: Settings) -> ColumnElement[Any]:
    return func.now() + timedelta(seconds=settings.job_lease_seconds)


def _transition(
    session: Session,
    run_id: uuid.UUID,
    current: RunStatus,
    new: RunStatus,
    *,
    generation: int | None = None,
    where: Sequence[ColumnElement[bool]] = (),
    **values: Any,
) -> bool:
    """Move a run from ``current`` to ``new`` if, and only if, it is still there."""
    check_transition(current, new)
    conditions = [ExtractionRun.id == run_id, ExtractionRun.status == current, *where]
    if generation is not None:
        conditions.append(ExtractionRun.claim_generation == generation)
    result = session.execute(
        update(ExtractionRun)
        .where(*conditions)
        .values(status=new, **values)
        .returning(ExtractionRun.id)
    )
    return result.first() is not None


# --- Creating runs ------------------------------------------------------------


def create_run(
    session: Session,
    *,
    workspace_id: uuid.UUID,
    document_version_id: uuid.UUID,
    schema_version_id: uuid.UUID,
    idempotency_key: str | None = None,
    requested_by_id: uuid.UUID | None = None,
) -> CreatedRun:
    """Insert a queued run and its stages in one transaction.

    With an ``idempotency_key``, repeating the request returns the original run
    instead of creating a second one. Reusing a key for a different document or
    schema version raises ``IdempotencyConflictError``.
    """

    def replay() -> CreatedRun | None:
        if idempotency_key is None:
            return None
        existing = session.scalars(
            select(ExtractionRun).where(
                ExtractionRun.workspace_id == workspace_id,
                ExtractionRun.idempotency_key == idempotency_key,
            )
        ).first()
        if existing is None:
            return None
        if (existing.document_version_id, existing.schema_version_id) != (
            document_version_id,
            schema_version_id,
        ):
            raise IdempotencyConflictError
        return CreatedRun(existing, created=False)

    with session.begin():
        if (found := replay()) is not None:
            return found
        has_document = session.scalar(
            select(DocumentVersion.id).where(
                DocumentVersion.id == document_version_id,
                DocumentVersion.workspace_id == workspace_id,
                # Only versions that passed every upload check may be processed.
                DocumentVersion.status == "ready",
            )
        )
        has_schema = session.scalar(
            select(ExtractionSchemaVersion.id).where(
                ExtractionSchemaVersion.id == schema_version_id,
                ExtractionSchemaVersion.workspace_id == workspace_id,
            )
        )
        if has_document is None or has_schema is None:
            raise ReferenceNotFoundError

        statement = pg_insert(ExtractionRun).values(
            workspace_id=workspace_id,
            document_version_id=document_version_id,
            schema_version_id=schema_version_id,
            idempotency_key=idempotency_key,
            requested_by_id=requested_by_id,
        )
        if idempotency_key is not None:
            statement = statement.on_conflict_do_nothing(
                index_elements=["workspace_id", "idempotency_key"]
            )
        run_id = session.execute(statement.returning(ExtractionRun.id)).scalar()
        if run_id is None:
            # Lost a race with a concurrent request that used the same key.
            if (found := replay()) is not None:
                return found
            raise RuntimeError("idempotent insert found no existing run")  # pragma: no cover
        session.execute(
            insert(RunStage),
            [
                {"workspace_id": workspace_id, "run_id": run_id, "name": name, "position": i}
                for i, name in enumerate(STAGE_NAMES, start=1)
            ],
        )
        run = session.scalars(
            select(ExtractionRun)
            .where(ExtractionRun.id == run_id)
            .execution_options(populate_existing=True)
        ).one()
    return CreatedRun(run, created=True)


# --- Dispatch -------------------------------------------------------------------


def claim_for_dispatch(
    session: Session,
    settings: Settings,
    *,
    run_ids: Sequence[uuid.UUID] | None = None,
    limit: int = RECOVERY_BATCH_SIZE,
) -> list[uuid.UUID]:
    """Mark queued runs as sent and return their ids.

    With ``run_ids``, those runs are picked if still queued. Without, the sweep
    picks runs that were never sent, or were sent longer ago than the grace
    period without a worker picking them up, and whose backoff has passed.
    """
    with session.begin():
        query = select(ExtractionRun.id).where(ExtractionRun.status == RunStatus.QUEUED)
        if run_ids is not None:
            query = query.where(ExtractionRun.id.in_(run_ids))
        else:
            stale = func.now() - timedelta(seconds=settings.job_dispatch_grace_seconds)
            query = query.where(
                or_(ExtractionRun.dispatched_at.is_(None), ExtractionRun.dispatched_at < stale),
                or_(
                    ExtractionRun.next_attempt_at.is_(None),
                    ExtractionRun.next_attempt_at <= func.now(),
                ),
            )
        ids = list(
            session.scalars(
                query.order_by(ExtractionRun.created_at)
                .limit(limit)
                .with_for_update(skip_locked=True)
            )
        )
        if ids:
            session.execute(
                update(ExtractionRun)
                .where(ExtractionRun.id.in_(ids))
                .values(dispatched_at=func.now())
            )
    return ids


def release_dispatch(session: Session, run_ids: Sequence[uuid.UUID]) -> None:
    """Undo ``claim_for_dispatch`` for runs whose message could not be sent."""
    if not run_ids:
        return
    with session.begin():
        session.execute(
            update(ExtractionRun)
            .where(ExtractionRun.id.in_(run_ids), ExtractionRun.status == RunStatus.QUEUED)
            .values(dispatched_at=None)
        )


def dispatch_runs(
    session: Session,
    settings: Settings,
    send: Sender,
    *,
    run_ids: Sequence[uuid.UUID] | None = None,
    countdown: int = 0,
) -> int:
    """Send queued runs to the queue. Returns how many were sent.

    A broker failure never raises: the run stays queued in PostgreSQL with
    ``dispatched_at`` cleared, and the next recovery sweep sends it. After the
    first failure the rest are released without trying, so an outage costs one
    timeout rather than one per run.
    """
    ids = claim_for_dispatch(session, settings, run_ids=run_ids)
    sent = 0
    for position, run_id in enumerate(ids):
        try:
            send(run_id, countdown)
        except Exception as error:  # noqa: BLE001 - any broker failure is recoverable
            logger.warning("queue unavailable, leaving runs for recovery: %s", type(error).__name__)
            release_dispatch(session, ids[position:])
            break
        sent += 1
    return sent


# --- Worker side: claim, run stages, complete or fail ----------------------------


def claim_run(session: Session, run_id: uuid.UUID, settings: Settings) -> RunClaim | None:
    """Take ownership of a queued run. ``None`` means do nothing.

    That covers duplicate delivery (another worker already has it, or it is
    finished) and early delivery (retry backoff has not passed).
    """
    check_transition(RunStatus.QUEUED, RunStatus.PROCESSING)
    with session.begin():
        row = session.execute(
            update(ExtractionRun)
            .where(
                ExtractionRun.id == run_id,
                ExtractionRun.status == RunStatus.QUEUED,
                or_(
                    ExtractionRun.next_attempt_at.is_(None),
                    ExtractionRun.next_attempt_at <= func.now(),
                ),
            )
            .values(
                status=RunStatus.PROCESSING,
                claim_generation=ExtractionRun.claim_generation + 1,
                lease_expires_at=_lease(settings),
                started_at=func.coalesce(ExtractionRun.started_at, func.now()),
                next_attempt_at=None,
            )
            .returning(
                ExtractionRun.workspace_id,
                ExtractionRun.document_version_id,
                ExtractionRun.schema_version_id,
                ExtractionRun.claim_generation,
            )
        ).first()
    if row is None:
        return None
    return RunClaim(run_id, row[0], row[1], row[2], row[3])


def _renew_lease(session: Session, claim: RunClaim, settings: Settings) -> bool:
    """Extend the lease if the claim is still valid. Also locks the run row."""
    renewed = session.execute(
        update(ExtractionRun)
        .where(
            ExtractionRun.id == claim.run_id,
            ExtractionRun.status == RunStatus.PROCESSING,
            ExtractionRun.claim_generation == claim.generation,
            ExtractionRun.lease_expires_at > func.now(),
        )
        .values(lease_expires_at=_lease(settings))
        .returning(ExtractionRun.id)
    )
    return renewed.first() is not None


def begin_next_stage(session: Session, claim: RunClaim, settings: Settings) -> StageClaim | None:
    """Start the first pending stage. ``None`` means the claim was lost."""
    with session.begin():
        if not _renew_lease(session, claim, settings):
            return None
        stage = session.execute(
            update(RunStage)
            .where(
                RunStage.id
                == select(RunStage.id)
                .where(RunStage.run_id == claim.run_id, RunStage.status == StageStatus.PENDING)
                .order_by(RunStage.position)
                .limit(1)
                .scalar_subquery()
            )
            .values(
                status=StageStatus.PROCESSING,
                attempts=RunStage.attempts + 1,
                started_at=func.now(),
                completed_at=None,
            )
            .returning(RunStage.id, RunStage.name, RunStage.attempts)
        ).first()
        if stage is None:
            return None
        session.execute(
            update(ExtractionRun)
            .where(ExtractionRun.id == claim.run_id)
            .values(current_stage=stage.name)
        )
        previous = {
            name: output or {}
            for name, output in session.execute(
                select(RunStage.name, RunStage.output).where(
                    RunStage.run_id == claim.run_id, RunStage.status == StageStatus.COMPLETED
                )
            )
        }
    return StageClaim(stage.id, stage.name, stage.attempts, previous)


def complete_stage(
    session: Session, claim: RunClaim, stage: StageClaim, output: StageOutput, settings: Settings
) -> CompletionResult:
    """Atomically store a stage's results and mark it completed.

    Completes the whole run when this was the last stage. Field results are
    inserted with ``ON CONFLICT DO NOTHING`` and review revisions are never
    touched, so a repeated completion cannot duplicate or overwrite anything.
    """
    with session.begin():
        if not _renew_lease(session, claim, settings):
            return CompletionResult.STALE
        done = session.execute(
            update(RunStage)
            .where(
                RunStage.id == stage.stage_id,
                RunStage.status == StageStatus.PROCESSING,
                RunStage.attempts == stage.attempt,
            )
            .values(
                status=StageStatus.COMPLETED,
                output=output.data,
                completed_at=func.now(),
                error_code=None,
                error_message=None,
            )
            .returning(RunStage.id)
        ).first()
        if done is None:
            return CompletionResult.STALE
        if output.field_results:
            session.execute(
                pg_insert(FieldResult)
                .values(
                    [
                        {
                            "workspace_id": claim.workspace_id,
                            "run_id": claim.run_id,
                            "field_key": item.field_key,
                            "value": item.value,
                            "confidence": item.confidence,
                            "evidence": item.evidence,
                        }
                        for item in output.field_results
                    ]
                )
                .on_conflict_do_nothing(index_elements=["run_id", "field_key"])
            )
        remaining = session.scalar(
            select(func.count())
            .select_from(RunStage)
            .where(RunStage.run_id == claim.run_id, RunStage.status != StageStatus.COMPLETED)
        )
        if remaining:
            return CompletionResult.STAGE_DONE
        finished = _transition(
            session,
            claim.run_id,
            RunStatus.PROCESSING,
            RunStatus.READY_FOR_REVIEW,
            generation=claim.generation,
            completed_at=func.now(),
            lease_expires_at=None,
            current_stage=None,
            error_code=None,
            error_message=None,
        )
        return CompletionResult.RUN_DONE if finished else CompletionResult.STALE


def retry_delay_seconds(settings: Settings, attempt: int) -> int:
    exponent = min(max(attempt - 1, 0), 20)
    delay: int = settings.job_retry_backoff_seconds * 2**exponent
    return min(delay, settings.job_retry_backoff_max_seconds)


def fail_stage(
    session: Session, claim: RunClaim, stage: StageClaim, error: StageError, settings: Settings
) -> FailureResult:
    """Record a stage failure: retry with backoff while attempts remain, else fail the run."""
    with session.begin():
        owned = session.execute(
            select(ExtractionRun.id)
            .where(
                ExtractionRun.id == claim.run_id,
                ExtractionRun.status == RunStatus.PROCESSING,
                ExtractionRun.claim_generation == claim.generation,
            )
            .with_for_update()
        ).first()
        if owned is None:
            return FailureResult(stale=True)
        will_retry = error.retryable and stage.attempt < settings.job_max_attempts
        stage_update = session.execute(
            update(RunStage)
            .where(
                RunStage.id == stage.stage_id,
                RunStage.status == StageStatus.PROCESSING,
                RunStage.attempts == stage.attempt,
            )
            .values(
                status=StageStatus.PENDING if will_retry else StageStatus.FAILED,
                error_code=error.code,
                error_message=error.message,
            )
            .returning(RunStage.id)
        ).first()
        if stage_update is None:
            return FailureResult(stale=True)
        if will_retry:
            delay = retry_delay_seconds(settings, stage.attempt)
            _transition(
                session,
                claim.run_id,
                RunStatus.PROCESSING,
                RunStatus.QUEUED,
                generation=claim.generation,
                lease_expires_at=None,
                next_attempt_at=func.now() + timedelta(seconds=delay),
                dispatched_at=None,
            )
            return FailureResult(retry=True, countdown=delay)
        message = error.message
        if error.retryable:
            message = f"{message} Gave up after {stage.attempt} attempts."
        _transition(
            session,
            claim.run_id,
            RunStatus.PROCESSING,
            RunStatus.FAILED,
            generation=claim.generation,
            lease_expires_at=None,
            completed_at=func.now(),
            error_code=error.code,
            error_message=message,
        )
        return FailureResult()


# --- Recovery -------------------------------------------------------------------


def recover_interrupted_runs(session: Session, settings: Settings) -> RecoveryReport:
    """Re-queue runs whose worker vanished, or fail them when attempts are used up.

    A run is interrupted when it is ``processing`` but its lease has expired:
    the worker crashed, was killed, or lost its connection. The crashed attempt
    counts against ``job_max_attempts`` so a run that kills its worker cannot
    loop forever.
    """
    requeued = failed = 0
    with session.begin():
        runs = session.scalars(
            select(ExtractionRun)
            .where(
                ExtractionRun.status == RunStatus.PROCESSING,
                ExtractionRun.lease_expires_at < func.now(),
            )
            .order_by(ExtractionRun.lease_expires_at)
            .limit(RECOVERY_BATCH_SIZE)
            .with_for_update(skip_locked=True)
        ).all()
        for run in runs:
            stage = session.scalars(
                select(RunStage).where(
                    RunStage.run_id == run.id, RunStage.status == StageStatus.PROCESSING
                )
            ).first()
            if stage is not None and stage.attempts >= settings.job_max_attempts:
                stage.status = StageStatus.FAILED
                stage.error_code = "worker_lost"
                stage.error_message = f"The worker stopped during the {stage.name} stage."
                check_transition(RunStatus.PROCESSING, RunStatus.FAILED)
                run.status = RunStatus.FAILED
                run.error_code = "worker_lost"
                run.error_message = (
                    f"The worker stopped repeatedly during the {stage.name} stage. "
                    "Start a new extraction run; contact support if it keeps happening."
                )
                run.completed_at = func.now()
                run.lease_expires_at = None
                failed += 1
                continue
            if stage is not None:
                stage.status = StageStatus.PENDING
                stage.error_code = "worker_lost"
                stage.error_message = f"The worker stopped during the {stage.name} stage."
            check_transition(RunStatus.PROCESSING, RunStatus.QUEUED)
            run.status = RunStatus.QUEUED
            run.lease_expires_at = None
            run.next_attempt_at = None
            run.dispatched_at = None
            requeued += 1
    return RecoveryReport(requeued=requeued, failed=failed)


def run_recovery_sweep(
    session: Session, settings: Settings, send: Sender
) -> tuple[RecoveryReport, int]:
    """Recover interrupted runs, then (re)send every queued run that is due."""
    report = recover_interrupted_runs(session, settings)
    return report, dispatch_runs(session, settings, send)


# --- Queue listing and retry ----------------------------------------------------

LIST_ROLES = frozenset({"owner", "admin", "reviewer", "viewer"})
RETRY_ROLES = frozenset({"owner", "admin", "reviewer"})
MAX_PAGE_SIZE = 100


class InvalidCursorError(Exception):
    pass


class RunNotFoundError(Exception):
    pass


class NotRetryableError(Exception):
    """Only a failed run whose document version is still ready can be retried."""


@dataclass(frozen=True)
class QueueItem:
    run: ExtractionRun
    document_id: uuid.UUID
    document_title: str
    version_number: int
    filename: str
    completed_stages: int
    total_stages: int
    retried_by_run_id: uuid.UUID | None


@dataclass(frozen=True)
class QueuePage:
    items: list[QueueItem]
    next_cursor: str | None


@dataclass(frozen=True)
class RetryResult:
    run: ExtractionRun
    created: bool


def encode_cursor(created_at: datetime, run_id: uuid.UUID) -> str:
    raw = f"{created_at.isoformat()}|{run_id}".encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode()
        stamp, _, run_id = raw.partition("|")
        created_at = datetime.fromisoformat(stamp)
        if created_at.tzinfo is None:
            raise ValueError("naive timestamp")
        return created_at, uuid.UUID(run_id)
    except ValueError as error:  # includes UnicodeDecodeError and binascii.Error
        raise InvalidCursorError from error


def list_runs(
    session: Session,
    *,
    workspace_id: uuid.UUID,
    user_id: uuid.UUID,
    statuses: Sequence[RunStatus] = (),
    limit: int = 25,
    cursor: str | None = None,
) -> QueuePage:
    """One page of runs, newest first, for a workspace the user belongs to.

    Pages are keyset-paginated on ``(created_at, id)``. That pair is unique and
    never changes, so a run that changes status between requests cannot move,
    repeat or vanish, and new runs only appear ahead of the first page.
    """
    limit = max(1, min(limit, MAX_PAGE_SIZE))
    after = decode_cursor(cursor) if cursor else None
    try:
        require_role(session, workspace_id, user_id, LIST_ROLES)
        retry = aliased(ExtractionRun)
        stages = (
            select(
                RunStage.run_id,
                func.count().label("total"),
                func.count().filter(RunStage.status == StageStatus.COMPLETED).label("done"),
            )
            .group_by(RunStage.run_id)
            .subquery()
        )
        query = (
            select(
                ExtractionRun,
                Document.id,
                Document.title,
                DocumentVersion.version_number,
                DocumentVersion.original_filename,
                func.coalesce(stages.c.done, 0),
                func.coalesce(stages.c.total, 0),
                retry.id,
            )
            .join(
                DocumentVersion,
                (DocumentVersion.id == ExtractionRun.document_version_id)
                & (DocumentVersion.workspace_id == ExtractionRun.workspace_id),
            )
            .join(
                Document,
                (Document.id == DocumentVersion.document_id)
                & (Document.workspace_id == DocumentVersion.workspace_id),
            )
            .outerjoin(stages, stages.c.run_id == ExtractionRun.id)
            .outerjoin(
                retry,
                (retry.retry_of_run_id == ExtractionRun.id)
                & (retry.workspace_id == ExtractionRun.workspace_id),
            )
            .where(ExtractionRun.workspace_id == workspace_id)
            .order_by(ExtractionRun.created_at.desc(), ExtractionRun.id.desc())
            .limit(limit + 1)
        )
        if statuses:
            query = query.where(ExtractionRun.status.in_([s.value for s in statuses]))
        if after is not None:
            query = query.where(tuple_(ExtractionRun.created_at, ExtractionRun.id) < after)
        rows = session.execute(query).all()
    finally:
        session.rollback()  # end the read-only transaction
    page = rows[:limit]
    items = [QueueItem(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7]) for r in page]
    next_cursor = None
    if len(rows) > limit:
        last = items[-1].run
        next_cursor = encode_cursor(last.created_at, last.id)
    return QueuePage(items, next_cursor)


def retry_run(
    session: Session,
    *,
    workspace_id: uuid.UUID,
    user_id: uuid.UUID,
    run_id: uuid.UUID,
) -> RetryResult:
    """Start a new run that retries a failed one.

    The failed run is never modified, so its error, stages and any review
    revisions stay as they were (provenance is kept and approved revisions
    cannot be overwritten). The new run points back at it through
    ``retry_of_run_id``, which is unique: a second or concurrent request returns
    the run the first one created instead of starting more work.
    """
    with session.begin():
        require_role(session, workspace_id, user_id, RETRY_ROLES)
        # Locking the failed run serializes concurrent retries of it.
        failed = session.scalars(
            select(ExtractionRun)
            .where(ExtractionRun.id == run_id, ExtractionRun.workspace_id == workspace_id)
            .with_for_update()
        ).first()
        if failed is None:
            raise RunNotFoundError
        existing = session.scalars(
            select(ExtractionRun).where(
                ExtractionRun.retry_of_run_id == failed.id,
                ExtractionRun.workspace_id == workspace_id,
            )
        ).first()
        if existing is not None:
            return RetryResult(existing, created=False)
        if failed.status != RunStatus.FAILED:
            raise NotRetryableError
        version_ready = session.scalar(
            select(DocumentVersion.id).where(
                DocumentVersion.id == failed.document_version_id,
                DocumentVersion.workspace_id == workspace_id,
                DocumentVersion.status == "ready",
            )
        )
        if version_ready is None:
            raise NotRetryableError
        new_id = session.execute(
            insert(ExtractionRun)
            .values(
                workspace_id=workspace_id,
                document_version_id=failed.document_version_id,
                schema_version_id=failed.schema_version_id,
                retry_of_run_id=failed.id,
                requested_by_id=user_id,
            )
            .returning(ExtractionRun.id)
        ).scalar_one()
        session.execute(
            insert(RunStage),
            [
                {"workspace_id": workspace_id, "run_id": new_id, "name": name, "position": i}
                for i, name in enumerate(STAGE_NAMES, start=1)
            ],
        )
        session.add(
            AuditEvent(
                workspace_id=workspace_id,
                actor_user_id=user_id,
                action="run.retry",
                target_type="extraction_run",
                target_id=new_id,
                details={"retry_of_run_id": str(failed.id)},
            )
        )
        run = session.scalars(
            select(ExtractionRun)
            .where(ExtractionRun.id == new_id)
            .execution_options(populate_existing=True)
        ).one()
    return RetryResult(run, created=True)
