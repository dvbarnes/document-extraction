"""HTTP endpoints for starting and watching extraction runs.

The status endpoint reads PostgreSQL only. It never asks the queue, so what the
UI shows does not depend on Redis or on whether a message is still in flight.
"""

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import Settings, get_settings
from app.db import get_session
from app.jobs import service
from app.jobs.service import Sender
from app.jobs.states import RunStatus, StageStatus
from app.models import ExtractionRun, RunStage
from app.uploads.service import ForbiddenError

router = APIRouter(prefix="/extraction-runs", tags=["extraction runs"])


def get_sender() -> Sender:
    # Imported lazily so tests can override the dependency without a broker.
    from app.jobs.celery_app import send_run

    return send_run


class CreateRunRequest(BaseModel):
    workspace_id: uuid.UUID
    document_version_id: uuid.UUID
    schema_version_id: uuid.UUID


class RunReference(BaseModel):
    id: uuid.UUID
    status: RunStatus
    status_url: str


class StageView(BaseModel):
    name: str
    status: StageStatus
    attempts: int
    error_code: str | None
    error_message: str | None
    started_at: datetime | None
    completed_at: datetime | None


class Progress(BaseModel):
    completed_stages: int
    total_stages: int
    percent: int


class RunError(BaseModel):
    code: str
    message: str


class RunView(BaseModel):
    id: uuid.UUID
    status: RunStatus
    current_stage: str | None
    progress: Progress
    stages: list[StageView]
    error: RunError | None
    created_at: datetime
    started_at: datetime | None
    completed_at: datetime | None


def _reference(run: ExtractionRun) -> RunReference:
    return RunReference(
        id=run.id,
        status=RunStatus(run.status),
        status_url=f"/api/extraction-runs/{run.id}?workspace_id={run.workspace_id}",
    )


@router.post(
    "",
    status_code=status.HTTP_202_ACCEPTED,
    responses={
        status.HTTP_200_OK: {"model": RunReference, "description": "Idempotent replay"},
        status.HTTP_404_NOT_FOUND: {"description": "Document or schema version not found"},
        status.HTTP_409_CONFLICT: {"description": "Idempotency key reused for another request"},
    },
)
def create_run(
    body: CreateRunRequest,
    response: Response,
    session: Annotated[Session, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    send: Annotated[Sender, Depends(get_sender)],
    idempotency_key: Annotated[str | None, Header(min_length=1, max_length=200)] = None,
) -> RunReference:
    """Queue an extraction and return immediately with a run reference.

    Poll the ``status_url`` for progress. Send an ``Idempotency-Key`` header so
    that retrying a request that timed out does not start a second run.
    """
    try:
        created = service.create_run(
            session,
            workspace_id=body.workspace_id,
            document_version_id=body.document_version_id,
            schema_version_id=body.schema_version_id,
            idempotency_key=idempotency_key,
        )
    except service.ReferenceNotFoundError:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND, "Document or schema version not found"
        ) from None
    except service.IdempotencyConflictError:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "Idempotency-Key was already used for a different request"
        ) from None
    if not created.created:
        response.status_code = status.HTTP_200_OK
    else:
        # Best effort. If the queue is down the run stays queued in PostgreSQL
        # and the recovery sweep sends it once the queue is back.
        service.dispatch_runs(session, settings, send, run_ids=[created.run.id])
    return _reference(created.run)


@router.get("/{run_id}", responses={status.HTTP_404_NOT_FOUND: {"description": "Unknown run"}})
def get_run(
    run_id: uuid.UUID,
    workspace_id: Annotated[uuid.UUID, Query()],
    session: Annotated[Session, Depends(get_session)],
) -> RunView:
    run = session.scalars(
        select(ExtractionRun).where(
            ExtractionRun.id == run_id, ExtractionRun.workspace_id == workspace_id
        )
    ).first()
    if run is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Run not found")
    stages = session.scalars(
        select(RunStage).where(RunStage.run_id == run.id).order_by(RunStage.position)
    ).all()
    session.rollback()  # end the read-only transaction
    completed = sum(1 for s in stages if s.status == StageStatus.COMPLETED)
    total = len(stages)
    error: dict[str, Any] | None = None
    if run.error_code is not None:
        error = {"code": run.error_code, "message": run.error_message or ""}
    return RunView(
        id=run.id,
        status=RunStatus(run.status),
        current_stage=run.current_stage,
        progress=Progress(
            completed_stages=completed,
            total_stages=total,
            percent=(100 * completed // total) if total else 0,
        ),
        stages=[
            StageView(
                name=s.name,
                status=StageStatus(s.status),
                attempts=s.attempts,
                error_code=s.error_code,
                error_message=s.error_message,
                started_at=s.started_at,
                completed_at=s.completed_at,
            )
            for s in stages
        ],
        error=RunError(**error) if error else None,
        created_at=run.created_at,
        started_at=run.started_at,
        completed_at=run.completed_at,
    )


# --- Queue listing and retry ----------------------------------------------------

queue_router = APIRouter(prefix="/document-queue", tags=["document queue"])

FORBIDDEN = {"code": "forbidden", "message": "You cannot do that in this workspace."}


class QueueRun(BaseModel):
    run_id: uuid.UUID
    document_id: uuid.UUID
    document_title: str
    version_number: int
    filename: str
    status: RunStatus
    current_stage: str | None
    progress: Progress
    error: RunError | None
    # True when a reviewer can open the extraction results.
    review_ready: bool
    can_retry: bool
    retry_of_run_id: uuid.UUID | None
    retried_by_run_id: uuid.UUID | None
    created_at: datetime
    updated_at: datetime
    completed_at: datetime | None


class QueuePageView(BaseModel):
    items: list[QueueRun]
    next_cursor: str | None


def _queue_run(item: service.QueueItem) -> QueueRun:
    run = item.run
    total = item.total_stages
    return QueueRun(
        run_id=run.id,
        document_id=item.document_id,
        document_title=item.document_title,
        version_number=item.version_number,
        filename=item.filename,
        status=RunStatus(run.status),
        current_stage=run.current_stage,
        progress=Progress(
            completed_stages=item.completed_stages,
            total_stages=total,
            percent=(100 * item.completed_stages // total) if total else 0,
        ),
        error=(
            RunError(code=run.error_code, message=run.error_message or "")
            if run.error_code is not None
            else None
        ),
        review_ready=run.status == RunStatus.READY_FOR_REVIEW,
        can_retry=run.status == RunStatus.FAILED and item.retried_by_run_id is None,
        retry_of_run_id=run.retry_of_run_id,
        retried_by_run_id=item.retried_by_run_id,
        created_at=run.created_at,
        updated_at=run.updated_at,
        completed_at=run.completed_at,
    )


@queue_router.get("", responses={403: {"description": "Not a member of the workspace"}})
def list_queue(
    workspace_id: Annotated[uuid.UUID, Query()],
    user_id: Annotated[uuid.UUID, Query()],
    session: Annotated[Session, Depends(get_session)],
    status_filter: Annotated[list[RunStatus] | None, Query(alias="status")] = None,
    limit: Annotated[int, Query(ge=1, le=service.MAX_PAGE_SIZE)] = 25,
    cursor: Annotated[str | None, Query(max_length=200)] = None,
) -> QueuePageView:
    """Runs of one workspace, newest first, with a cursor for the next page.

    ``status`` may be repeated to filter. Progress comes from persisted stage
    rows, so it is accurate whether or not the queue or a worker is up.
    """
    try:
        page = service.list_runs(
            session,
            workspace_id=workspace_id,
            user_id=user_id,
            statuses=status_filter or (),
            limit=limit,
            cursor=cursor,
        )
    except ForbiddenError:
        raise HTTPException(status.HTTP_403_FORBIDDEN, FORBIDDEN) from None
    except service.InvalidCursorError:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            {"code": "invalid_cursor", "message": "The page cursor is not valid."},
        ) from None
    return QueuePageView(items=[_queue_run(i) for i in page.items], next_cursor=page.next_cursor)


class RetryRequest(BaseModel):
    workspace_id: uuid.UUID
    user_id: uuid.UUID


@router.post(
    "/{run_id}/retry",
    status_code=status.HTTP_202_ACCEPTED,
    responses={
        status.HTTP_200_OK: {"model": RunReference, "description": "Already retried"},
        status.HTTP_403_FORBIDDEN: {"description": "Role cannot retry runs"},
        status.HTTP_404_NOT_FOUND: {"description": "Unknown run in this workspace"},
        status.HTTP_409_CONFLICT: {"description": "The run is not a failed, retryable run"},
    },
)
def retry_run(
    run_id: uuid.UUID,
    body: RetryRequest,
    response: Response,
    session: Annotated[Session, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    send: Annotated[Sender, Depends(get_sender)],
) -> RunReference:
    """Retry a failed run as a new run. Repeating the request is safe.

    The failed run is left untouched. A repeat (double click, two tabs) returns
    the run created by the first request with 200 instead of starting another.
    """
    try:
        result = service.retry_run(
            session, workspace_id=body.workspace_id, user_id=body.user_id, run_id=run_id
        )
    except ForbiddenError:
        raise HTTPException(status.HTTP_403_FORBIDDEN, FORBIDDEN) from None
    except service.RunNotFoundError:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND, {"code": "not_found", "message": "Run not found."}
        ) from None
    except service.NotRetryableError:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            {"code": "not_retryable", "message": "Only failed runs can be retried."},
        ) from None
    if not result.created:
        response.status_code = status.HTTP_200_OK
    else:
        service.dispatch_runs(session, settings, send, run_ids=[result.run.id])
    return _reference(result.run)
