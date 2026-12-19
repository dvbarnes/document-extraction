"""HTTP endpoints for the documents of a project.

The caller comes from ``get_current_user_id`` and the workspace from the project
in the path: the client never sends a user, workspace or role. Anything the
caller may not access is a ``404 not_found``.
"""

import uuid
from datetime import date, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.auth import get_current_user_id
from app.config import Settings, get_settings
from app.db import get_session
from app.documents import service
from app.storage import ObjectStorage, StorageError
from app.uploads import service as uploads
from app.uploads.api import (
    ErrorBody,
    InitiateUploadResponse,
    get_scanner,
    get_storage,
)
from app.uploads.scanner import Scanner
from app.uploads.validation import REJECTION_MESSAGES

router = APIRouter(prefix="/projects/{project_id}/documents", tags=["documents"])

CurrentUser = Annotated[uuid.UUID, Depends(get_current_user_id)]
DbSession = Annotated[Session, Depends(get_session)]


class RejectionView(BaseModel):
    code: str
    message: str


class LatestVersionView(BaseModel):
    id: uuid.UUID
    version_number: int
    status: str
    original_filename: str
    size_bytes: int
    rejection: RejectionView | None
    created_at: datetime


class DocumentItem(BaseModel):
    id: uuid.UUID
    title: str
    created_at: datetime
    latest_version: LatestVersionView
    review_available: bool


class DocumentList(BaseModel):
    items: list[DocumentItem]
    next_cursor: str | None


class UploadRequest(BaseModel):
    filename: str = Field(min_length=1, max_length=1000)
    size_bytes: int
    content_type: str = Field(max_length=255)


def _error(status_code: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code, {"code": code, "message": message})


def _not_found() -> HTTPException:
    return _error(status.HTTP_404_NOT_FOUND, "not_found", "Not found.")


def _item(row: service.DocumentRow) -> DocumentItem:
    latest = row.latest_version
    return DocumentItem(
        id=row.id,
        title=row.title,
        created_at=row.created_at,
        review_available=row.review_available,
        latest_version=LatestVersionView(
            id=latest.id,
            version_number=latest.version_number,
            status=latest.status,
            original_filename=latest.original_filename,
            size_bytes=latest.size_bytes,
            rejection=RejectionView(code=latest.rejection.code, message=latest.rejection.message)
            if latest.rejection
            else None,
            created_at=latest.created_at,
        ),
    )


UNAUTHENTICATED: dict[int | str, dict[str, Any]] = {
    401: {"model": ErrorBody, "description": "Not signed in"}
}
NOT_FOUND_RESPONSE: dict[int | str, dict[str, Any]] = {
    404: {"model": ErrorBody, "description": "Inaccessible project, document or role"}
}


@router.get(
    "",
    responses={
        **UNAUTHENTICATED,
        **NOT_FOUND_RESPONSE,
        422: {
            "description": "invalid_status, invalid_date_range, invalid_cursor "
            "or a malformed parameter"
        },
    },
)
def list_documents(
    project_id: uuid.UUID,
    user_id: CurrentUser,
    session: DbSession,
    q: Annotated[str | None, Query(max_length=200)] = None,
    status_filter: Annotated[str | None, Query(alias="status")] = None,
    uploaded_from: date | None = None,
    uploaded_to: date | None = None,
    sort: Literal["uploaded_at", "title", "size"] = "uploaded_at",
    order: Literal["asc", "desc"] | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: str | None = None,
) -> DocumentList:
    """Documents of a project, each with its latest version."""
    try:
        statuses = service.parse_statuses(status_filter)
        page = service.list_documents(
            session,
            user_id,
            project_id,
            q=(q.strip() or None) if q else None,
            statuses=statuses,
            uploaded_from=uploaded_from,
            uploaded_to=uploaded_to,
            sort=sort,
            order=order,
            limit=limit,
            cursor=cursor,
        )
    except service.NotFoundError:
        raise _not_found() from None
    except service.InvalidStatusError:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "invalid_status",
            "Status must be pending_upload, ready, rejected or expired.",
        ) from None
    except service.InvalidDateRangeError:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "invalid_date_range",
            "The start date is after the end date.",
        ) from None
    except service.InvalidCursorError:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_cursor", "The cursor is not valid."
        ) from None
    return DocumentList(items=[_item(r) for r in page.items], next_cursor=page.next_cursor)


@router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    responses={
        **UNAUTHENTICATED,
        **NOT_FOUND_RESPONSE,
        400: {"model": ErrorBody, "description": "Bad file name or empty file"},
        413: {"model": ErrorBody, "description": "Over the size limit"},
        415: {"model": ErrorBody, "description": "Not declared as a PDF"},
        503: {"model": ErrorBody, "description": "Storage unavailable"},
    },
)
def initiate_upload(
    project_id: uuid.UUID,
    body: UploadRequest,
    user_id: CurrentUser,
    session: DbSession,
    settings: Annotated[Settings, Depends(get_settings)],
    storage: Annotated[ObjectStorage, Depends(get_storage)],
) -> InitiateUploadResponse:
    """Create a document with a pending version and get a URL to PUT the PDF to."""
    try:
        service.require_role(session, project_id, user_id, uploads.UPLOAD_ROLES)
        started = uploads.initiate_upload(
            session,
            storage,
            settings,
            workspace_id=project_id,
            user_id=user_id,
            filename=body.filename,
            size_bytes=body.size_bytes,
            content_type=body.content_type,
        )
    except (service.NotFoundError, uploads.ForbiddenError, uploads.NotFoundError):
        raise _not_found() from None
    except uploads.InvalidRequestError as error:
        code = {
            "unsupported_media_type": status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            "file_too_large": status.HTTP_413_CONTENT_TOO_LARGE,
        }.get(error.code, status.HTTP_400_BAD_REQUEST)
        raise _error(code, error.code, error.message) from None
    except StorageError:
        raise _error(503, "storage_unavailable", "File storage is unavailable.") from None
    return InitiateUploadResponse(
        document_id=started.document_id,
        version_id=started.version_id,
        version_number=started.version_number,
        upload_url=started.upload_url,
        upload_headers=started.required_headers,
        expires_in_seconds=started.expires_in,
        complete_url=(
            f"/api/projects/{project_id}/documents/{started.document_id}"
            f"/versions/{started.version_id}/complete"
        ),
    )


@router.post(
    "/{document_id}/versions/{version_id}/complete",
    responses={
        **UNAUTHENTICATED,
        **NOT_FOUND_RESPONSE,
        409: {"model": ErrorBody, "description": "No file uploaded yet; call again"},
        410: {"model": ErrorBody, "description": "Upload window expired"},
        422: {"model": ErrorBody, "description": "File rejected"},
        503: {"model": ErrorBody, "description": "Storage or scanner unavailable; call again"},
    },
)
def complete_upload(
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    version_id: uuid.UUID,
    user_id: CurrentUser,
    session: DbSession,
    settings: Annotated[Settings, Depends(get_settings)],
    storage: Annotated[ObjectStorage, Depends(get_storage)],
    scanner: Annotated[Scanner, Depends(get_scanner)],
) -> DocumentItem:
    """Check the uploaded file. ``200`` means it is ``ready``."""
    try:
        service.require_role(session, project_id, user_id, uploads.UPLOAD_ROLES)
        service.require_version(session, project_id, document_id, version_id)
        result = uploads.complete_upload(
            session,
            storage,
            scanner,
            settings,
            workspace_id=project_id,
            user_id=user_id,
            version_id=version_id,
        )
    except (service.NotFoundError, uploads.ForbiddenError, uploads.NotFoundError):
        raise _not_found() from None
    except uploads.UploadExpiredError:
        raise _error(410, "upload_expired", "The upload expired. Start a new upload.") from None
    except uploads.UploadNotReadyError as error:
        raise _error(
            409 if error.code == "file_missing" else 503, error.code, error.message
        ) from None
    if result.rejection is not None:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            result.rejection.value,
            REJECTION_MESSAGES[result.rejection],
        )
    try:
        return _item(service.get_document(session, project_id, document_id))
    except service.NotFoundError:
        raise _not_found() from None


@router.delete(
    "/{document_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses={
        **UNAUTHENTICATED,
        **NOT_FOUND_RESPONSE,
        409: {"model": ErrorBody, "description": "document_in_use: it has extraction runs"},
    },
)
def delete_document(
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    user_id: CurrentUser,
    session: DbSession,
    storage: Annotated[ObjectStorage, Depends(get_storage)],
) -> Response:
    """Permanently delete a document and its files. Owners and admins only."""
    try:
        service.delete_document(session, storage, user_id, project_id, document_id)
    except service.NotFoundError:
        raise _not_found() from None
    except service.DocumentInUseError:
        raise _error(
            status.HTTP_409_CONFLICT,
            "document_in_use",
            "This document has extraction runs and can't be deleted.",
        ) from None
    return Response(status_code=status.HTTP_204_NO_CONTENT)
