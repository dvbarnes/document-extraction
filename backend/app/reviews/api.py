"""HTTP endpoints for reviewing a document's current extraction.

Addressed by document: ``/projects/{project_id}/documents/{document_id}/review``.
The server resolves the document's current run; run ids never appear in URLs.
The caller comes from ``get_current_user_id``. Anything the caller may not
access (including a viewer trying to write) is ``404 not_found``.
"""

import uuid
from datetime import datetime
from decimal import Decimal
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.auth import get_current_user_id
from app.config import Settings, get_settings
from app.db import get_session
from app.jobs.api import get_sender
from app.jobs.service import Sender
from app.reviews import service
from app.storage import ObjectStorage, StorageError
from app.uploads import service as uploads
from app.uploads.api import ErrorBody, get_storage

router = APIRouter(prefix="/projects/{project_id}/documents/{document_id}/review", tags=["review"])

CurrentUser = Annotated[uuid.UUID, Depends(get_current_user_id)]
DbSession = Annotated[Session, Depends(get_session)]

RESPONSES: dict[int | str, dict[str, Any]] = {
    401: {"model": ErrorBody, "description": "Not signed in"},
    404: {"model": ErrorBody, "description": "Inaccessible project, document or role"},
}
WRITE_RESPONSES: dict[int | str, dict[str, Any]] = {
    **RESPONSES,
    409: {"description": "run_replaced or stale_revision"},
    422: {"description": "validation_failed, with field-specific errors"},
}


class EvidenceBox(BaseModel):
    x: float
    y: float
    width: float
    height: float


class EvidenceView(BaseModel):
    """Where a value came from. Boxes are in PDF points from the top-left of the
    unrotated page; ``page_width``/``page_height`` are that page's size in points."""

    page: int | None
    quote: str | None
    source: str | None
    bbox: EvidenceBox | None
    page_width: float | None
    page_height: float | None


class IssueView(BaseModel):
    code: str
    message: str


class FieldView(BaseModel):
    id: str
    display_name: str
    type: str
    required: bool
    max_length: int | None
    suggestion: Any
    confidence: Decimal | None
    evidence: EvidenceView | None
    value: Any
    edited: bool
    missing: bool
    error: IssueView | None


class RevisionView(BaseModel):
    revision_number: int
    status: str
    created_at: datetime


class RunView(BaseModel):
    """The current run. It identifies a save (``run_id``) but is never shown to users."""

    id: uuid.UUID
    extracted_at: datetime | None
    schema_id: uuid.UUID
    schema_name: str
    schema_version_number: int


class RerunView(BaseModel):
    status: str
    percent: int
    error: IssueView | None


class ReviewView(BaseModel):
    document_id: uuid.UUID
    title: str
    file_name: str
    run: RunView | None
    revision: RevisionView | None
    fields: list[FieldView]
    rerun: RerunView | None
    can_edit: bool


class SaveRequest(BaseModel):
    run_id: uuid.UUID
    # Revision this save is based on; 0 when nothing has been saved yet.
    base_revision_number: int
    # Every field's value by field id. ``null`` means no value.
    values: dict[str, Any]


class RerunRequest(BaseModel):
    # Omit to use the latest version of the document's current schema. Required
    # for a document's first extraction.
    schema_id: uuid.UUID | None = None


class FileView(BaseModel):
    url: str
    expires_in_seconds: int


def _error(status_code: int, code: str, message: str, **extra: Any) -> HTTPException:
    return HTTPException(status_code, {"code": code, "message": message, **extra})


def _not_found() -> HTTPException:
    return _error(status.HTTP_404_NOT_FOUND, "not_found", "Not found.")


def _view(review: service.Review) -> ReviewView:
    return ReviewView(
        document_id=review.document_id,
        title=review.title,
        file_name=review.file_name,
        run=RunView(**vars(review.run)) if review.run else None,
        revision=RevisionView(**vars(review.revision)) if review.revision else None,
        fields=[
            FieldView(
                **{k: v for k, v in vars(f).items() if k not in ("evidence", "error")},
                evidence=EvidenceView(**f.evidence) if f.evidence else None,
                error=IssueView(code=f.error.code, message=f.error.message) if f.error else None,
            )
            for f in review.fields
        ],
        rerun=RerunView(
            status=review.rerun.status,
            percent=review.rerun.percent,
            error=IssueView(
                code=review.rerun.error_code or "run_failed",
                message=review.rerun.error_message or "The extraction failed.",
            )
            if review.rerun.status == "failed"
            else None,
        )
        if review.rerun
        else None,
        can_edit=review.can_edit,
    )


def _write(
    session: Session,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    body: SaveRequest,
    kind: str,
) -> ReviewView:
    try:
        return _view(
            service.write_revision(
                session,
                user_id,
                project_id,
                document_id,
                status=kind,
                run_id=body.run_id,
                base_revision_number=body.base_revision_number,
                values=body.values,
            )
        )
    except service.NotFoundError:
        raise _not_found() from None
    except service.RunReplacedError:
        raise _error(
            status.HTTP_409_CONFLICT,
            "run_replaced",
            "A new extraction replaced these values. Reload to see them.",
        ) from None
    except service.StaleRevisionError:
        raise _error(
            status.HTTP_409_CONFLICT,
            "stale_revision",
            "Someone else saved changes since you opened this page. Reload to see them.",
        ) from None
    except service.ValidationFailedError as error:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation_failed",
            "Some values are not valid.",
            errors=[
                {"path": i.field_id, "code": i.code, "message": i.message} for i in error.issues
            ],
        ) from None


@router.get("", responses=RESPONSES)
def get_review(
    project_id: uuid.UUID, document_id: uuid.UUID, user_id: CurrentUser, session: DbSession
) -> ReviewView:
    """The document's current values, original suggestions, evidence and errors."""
    try:
        return _view(service.get_review(session, user_id, project_id, document_id))
    except service.NotFoundError:
        raise _not_found() from None


@router.put("", responses=WRITE_RESPONSES)
def save_draft(
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    body: SaveRequest,
    user_id: CurrentUser,
    session: DbSession,
) -> ReviewView:
    """Save a draft revision. A save is never an approval."""
    return _write(session, user_id, project_id, document_id, body, "draft")


@router.post("/approve", responses=WRITE_RESPONSES)
def approve(
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    body: SaveRequest,
    user_id: CurrentUser,
    session: DbSession,
) -> ReviewView:
    """Save an approved revision. Fails with 422 while a required value is missing or invalid."""
    return _write(session, user_id, project_id, document_id, body, "approved")


@router.post(
    "/rerun",
    status_code=status.HTTP_202_ACCEPTED,
    responses={
        **RESPONSES,
        409: {"model": ErrorBody, "description": "rerun_in_progress or no_ready_file"},
        422: {"model": ErrorBody, "description": "schema_required on a first extraction"},
    },
)
def rerun(
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    body: RerunRequest,
    user_id: CurrentUser,
    session: DbSession,
    settings: Annotated[Settings, Depends(get_settings)],
    send: Annotated[Sender, Depends(get_sender)],
) -> ReviewView:
    """Start an extraction (the first, or a re-run). Its values replace the current
    ones when it finishes."""
    try:
        return _view(
            service.start_rerun(
                session, send, settings, user_id, project_id, document_id, body.schema_id
            )
        )
    except service.NotFoundError:
        raise _not_found() from None
    except service.RerunInProgressError:
        raise _error(
            status.HTTP_409_CONFLICT, "rerun_in_progress", "An extraction is already running."
        ) from None
    except service.NoReadyVersionError:
        raise _error(
            status.HTTP_409_CONFLICT, "no_ready_file", "The document has no checked file."
        ) from None
    except service.SchemaRequiredError:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "schema_required",
            "Choose a schema for the first extraction.",
        ) from None


@router.get("/file", responses={**RESPONSES, 503: {"model": ErrorBody}})
def get_file(
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    user_id: CurrentUser,
    session: DbSession,
    settings: Annotated[Settings, Depends(get_settings)],
    storage: Annotated[ObjectStorage, Depends(get_storage)],
) -> FileView:
    """A short-lived URL for the PDF the current values were extracted from."""
    try:
        version_id = service.current_file_version(session, user_id, project_id, document_id)
        url, expires = uploads.download_url(
            session,
            storage,
            settings,
            workspace_id=project_id,
            user_id=user_id,
            version_id=version_id,
        )
    except (
        service.NotFoundError,
        uploads.ForbiddenError,
        uploads.NotFoundError,
        uploads.DownloadUnavailableError,
    ):
        raise _not_found() from None
    except StorageError:
        raise _error(503, "storage_unavailable", "File storage is unavailable.") from None
    return FileView(url=url, expires_in_seconds=expires)
