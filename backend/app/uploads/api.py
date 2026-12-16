"""HTTP endpoints for uploading and downloading PDFs.

``workspace_id`` and ``user_id`` are explicit until authentication (DVB-39) can
supply them. Authorization is already enforced: the user must belong to the
workspace with a role that allows the action.
"""

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.config import Settings, get_settings
from app.db import get_session
from app.models import DocumentVersion
from app.storage import ObjectStorage, S3Storage, StorageError
from app.uploads import service
from app.uploads.scanner import Scanner, build_scanner
from app.uploads.validation import REJECTION_MESSAGES

router = APIRouter(prefix="/document-versions", tags=["documents"])


def get_storage(settings: Annotated[Settings, Depends(get_settings)]) -> ObjectStorage:
    return S3Storage(settings)


def get_scanner(settings: Annotated[Settings, Depends(get_settings)]) -> Scanner:
    return build_scanner(settings)


class InitiateUploadRequest(BaseModel):
    workspace_id: uuid.UUID
    user_id: uuid.UUID
    filename: str = Field(min_length=1, max_length=1000)
    size_bytes: int
    content_type: str = Field(max_length=255)
    # Omit to create a new document; set to add a version to an existing one.
    document_id: uuid.UUID | None = None


class InitiateUploadResponse(BaseModel):
    document_id: uuid.UUID
    version_id: uuid.UUID
    version_number: int
    upload_url: str
    upload_method: str = "PUT"
    upload_headers: dict[str, str]
    expires_in_seconds: int
    complete_url: str


class CompleteUploadRequest(BaseModel):
    workspace_id: uuid.UUID
    user_id: uuid.UUID


class VersionView(BaseModel):
    id: uuid.UUID
    document_id: uuid.UUID
    version_number: int
    status: str
    original_filename: str
    size_bytes: int
    sha256: str | None
    created_at: datetime


class ErrorBody(BaseModel):
    code: str
    message: str


def _error(status_code: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code, {"code": code, "message": message})


def _view(version: DocumentVersion) -> VersionView:
    return VersionView(
        id=version.id,
        document_id=version.document_id,
        version_number=version.version_number,
        status=version.status,
        original_filename=version.original_filename,
        size_bytes=version.size_bytes,
        sha256=version.sha256,
        created_at=version.created_at,
    )


FORBIDDEN = (status.HTTP_403_FORBIDDEN, "forbidden", "You cannot do that in this workspace.")
NOT_FOUND = (status.HTTP_404_NOT_FOUND, "not_found", "Document version not found.")


@router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    responses={
        400: {"model": ErrorBody, "description": "Bad file name"},
        403: {"model": ErrorBody},
        404: {"model": ErrorBody, "description": "Unknown document"},
        413: {"model": ErrorBody, "description": "Over the size limit"},
        415: {"model": ErrorBody, "description": "Not declared as a PDF"},
        503: {"model": ErrorBody, "description": "Storage unavailable"},
    },
)
def initiate_upload(
    body: InitiateUploadRequest,
    session: Annotated[Session, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    storage: Annotated[ObjectStorage, Depends(get_storage)],
) -> InitiateUploadResponse:
    """Reserve a document version and get a one-time URL to PUT the PDF to."""
    try:
        started = service.initiate_upload(
            session,
            storage,
            settings,
            workspace_id=body.workspace_id,
            user_id=body.user_id,
            filename=body.filename,
            size_bytes=body.size_bytes,
            content_type=body.content_type,
            document_id=body.document_id,
        )
    except service.ForbiddenError:
        raise _error(*FORBIDDEN) from None
    except service.NotFoundError:
        raise _error(404, "not_found", "Document not found.") from None
    except service.InvalidRequestError as error:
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
        complete_url=f"/api/document-versions/{started.version_id}/complete",
    )


@router.post(
    "/{version_id}/complete",
    responses={
        403: {"model": ErrorBody},
        404: {"model": ErrorBody},
        409: {"model": ErrorBody, "description": "No file uploaded yet"},
        410: {"model": ErrorBody, "description": "Upload window expired"},
        422: {"model": ErrorBody, "description": "File rejected"},
        503: {"model": ErrorBody, "description": "Storage or scanner unavailable; retry"},
    },
)
def complete_upload(
    version_id: uuid.UUID,
    body: CompleteUploadRequest,
    session: Annotated[Session, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    storage: Annotated[ObjectStorage, Depends(get_storage)],
    scanner: Annotated[Scanner, Depends(get_scanner)],
) -> VersionView:
    """Validate and scan the uploaded file. ``200`` means it is ready for processing.

    Any other outcome means the document is not ingested. ``503`` and ``409``
    leave the version pending, so call this again.
    """
    try:
        result = service.complete_upload(
            session,
            storage,
            scanner,
            settings,
            workspace_id=body.workspace_id,
            user_id=body.user_id,
            version_id=version_id,
        )
    except service.ForbiddenError:
        raise _error(*FORBIDDEN) from None
    except service.NotFoundError:
        raise _error(*NOT_FOUND) from None
    except service.UploadExpiredError:
        raise _error(410, "upload_expired", "The upload expired. Start a new upload.") from None
    except service.UploadNotReadyError as error:
        code = 409 if error.code == "file_missing" else 503
        raise _error(code, error.code, error.message) from None
    if result.rejection is not None:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            result.rejection.value,
            REJECTION_MESSAGES[result.rejection],
        )
    return _view(result.version)


class DownloadResponse(BaseModel):
    url: str
    expires_in_seconds: int


@router.get(
    "/{version_id}/download",
    responses={
        403: {"model": ErrorBody},
        404: {"model": ErrorBody},
        409: {"model": ErrorBody, "description": "Version is not ready"},
    },
)
def download(
    version_id: uuid.UUID,
    workspace_id: Annotated[uuid.UUID, Query()],
    user_id: Annotated[uuid.UUID, Query()],
    session: Annotated[Session, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
    storage: Annotated[ObjectStorage, Depends(get_storage)],
) -> DownloadResponse:
    """A short-lived URL for the original PDF. Only ready versions can be downloaded."""
    try:
        url, expires = service.download_url(
            session,
            storage,
            settings,
            workspace_id=workspace_id,
            user_id=user_id,
            version_id=version_id,
        )
    except service.ForbiddenError:
        raise _error(*FORBIDDEN) from None
    except service.NotFoundError:
        raise _error(*NOT_FOUND) from None
    except service.DownloadUnavailableError:
        raise _error(409, "not_ready", "This document has not passed the upload checks.") from None
    except StorageError:
        raise _error(503, "storage_unavailable", "File storage is unavailable.") from None
    return DownloadResponse(url=url, expires_in_seconds=expires)
