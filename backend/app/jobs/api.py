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
