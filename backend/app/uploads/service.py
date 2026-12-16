"""Upload initiation, completion, download and cleanup.

Flow: ``initiate`` records a ``pending_upload`` version and returns a presigned
PUT URL. The client uploads straight to private storage, then calls ``complete``.
Only ``complete`` can make a version ``ready``, and only after the stored bytes
pass the size, content, encryption and malware checks.

Failure handling: anything that does not give a definite answer (storage down,
scanner down, database error) leaves the version ``pending_upload`` so the same
completion can simply be retried. Definite failures mark the version
``rejected`` and delete the stored object. Versions never completed expire and
are cleaned up by ``expire_stale_uploads``.

Every function opens its own transaction; pass a session with none in progress.
"""

import hashlib
import logging
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import PurePosixPath, PureWindowsPath

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.config import Settings
from app.models import AuditEvent, Document, DocumentVersion, WorkspaceMembership
from app.storage import ObjectNotFoundError, ObjectStorage, StorageError, object_key
from app.uploads.scanner import Scanner, ScannerUnavailableError
from app.uploads.validation import REJECTION_MESSAGES, RejectionCode, check_pdf

logger = logging.getLogger(__name__)

PDF_CONTENT_TYPE = "application/pdf"
UPLOAD_ROLES = frozenset({"owner", "admin", "reviewer"})
DOWNLOAD_ROLES = frozenset({"owner", "admin", "reviewer", "viewer"})
EXPIRE_BATCH_SIZE = 100


class ForbiddenError(Exception):
    """The user is not a member of the workspace with a sufficient role."""


class NotFoundError(Exception):
    """No such document or version in the workspace."""


class InvalidRequestError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class UploadNotReadyError(Exception):
    """Completion cannot be decided yet: no file, or storage/scanner unavailable."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class UploadExpiredError(Exception):
    pass


class DownloadUnavailableError(Exception):
    """The version is not ready, so its file is not released."""


@dataclass(frozen=True)
class Initiated:
    document_id: uuid.UUID
    version_id: uuid.UUID
    version_number: int
    upload_url: str
    expires_in: int
    required_headers: dict[str, str]


@dataclass(frozen=True)
class Completion:
    version: DocumentVersion
    rejection: RejectionCode | None


def clean_filename(raw: str) -> str:
    """The display name only: no directories, control characters or empty names."""
    name = PureWindowsPath(PurePosixPath(raw).name).name
    name = "".join(c for c in name if c.isprintable()).strip()
    if not name or name in {".", ".."}:
        raise InvalidRequestError("invalid_filename", "The file name is not valid.")
    return name[:500]


def _require_role(
    session: Session, workspace_id: uuid.UUID, user_id: uuid.UUID, roles: frozenset[str]
) -> None:
    role = session.scalar(
        select(WorkspaceMembership.role).where(
            WorkspaceMembership.workspace_id == workspace_id,
            WorkspaceMembership.user_id == user_id,
        )
    )
    if role not in roles:
        raise ForbiddenError


def _audit(
    session: Session,
    version: DocumentVersion,
    actor: uuid.UUID | None,
    action: str,
    details: dict[str, str],
) -> None:
    session.add(
        AuditEvent(
            workspace_id=version.workspace_id,
            actor_user_id=actor,
            action=action,
            target_type="document_version",
            target_id=version.id,
            details=details,
        )
    )


def initiate_upload(
    session: Session,
    storage: ObjectStorage,
    settings: Settings,
    *,
    workspace_id: uuid.UUID,
    user_id: uuid.UUID,
    filename: str,
    size_bytes: int,
    content_type: str,
    document_id: uuid.UUID | None = None,
) -> Initiated:
    """Record a pending version and return where to upload it.

    Without ``document_id`` a new document is created; with it, a new version of
    that document.
    """
    name = clean_filename(filename)
    if content_type.split(";")[0].strip().lower() != PDF_CONTENT_TYPE:
        raise InvalidRequestError("unsupported_media_type", "Only PDF files can be uploaded.")
    if size_bytes < 1:
        raise InvalidRequestError(
            REJECTION_CODE_EMPTY, REJECTION_MESSAGES[RejectionCode.EMPTY_FILE]
        )
    if size_bytes > settings.upload_max_bytes:
        raise InvalidRequestError(
            RejectionCode.TOO_LARGE,
            f"The file is larger than the {settings.upload_max_bytes} byte limit.",
        )
    expires_at = datetime.now(UTC) + timedelta(seconds=settings.upload_url_expiry_seconds)
    with session.begin():
        _require_role(session, workspace_id, user_id, UPLOAD_ROLES)
        if document_id is None:
            document = Document(workspace_id=workspace_id, title=name[:500], created_by_id=user_id)
            session.add(document)
            session.flush()
        else:
            # The row lock serializes concurrent uploads so version numbers stay unique.
            found = session.scalars(
                select(Document)
                .where(Document.id == document_id, Document.workspace_id == workspace_id)
                .with_for_update()
            ).first()
            if found is None:
                raise NotFoundError
            document = found
        number = (
            session.scalar(
                select(func.max(DocumentVersion.version_number)).where(
                    DocumentVersion.document_id == document.id
                )
            )
            or 0
        ) + 1
        version_id = uuid.uuid4()
        version = DocumentVersion(
            id=version_id,
            workspace_id=workspace_id,
            document_id=document.id,
            version_number=number,
            object_key=object_key(workspace_id, document.id, version_id),
            original_filename=name,
            content_type=PDF_CONTENT_TYPE,
            size_bytes=size_bytes,
            status="pending_upload",
            upload_expires_at=expires_at,
            uploaded_by_id=user_id,
        )
        session.add(version)
        session.flush()
        _audit(session, version, user_id, "document_version.upload_initiated", {})
        try:
            url = storage.presign_upload(
                version.object_key,
                size_bytes=size_bytes,
                content_type=PDF_CONTENT_TYPE,
                expires_in=settings.upload_url_expiry_seconds,
            )
        except StorageError:
            # Nothing was promised to the client: roll the pending row back.
            session.rollback()
            raise
        document_id_out = document.id
    return Initiated(
        document_id=document_id_out,
        version_id=version_id,
        version_number=number,
        upload_url=url,
        expires_in=settings.upload_url_expiry_seconds,
        required_headers={"Content-Type": PDF_CONTENT_TYPE},
    )


REJECTION_CODE_EMPTY = RejectionCode.EMPTY_FILE.value


def _reject(
    session: Session,
    storage: ObjectStorage,
    version: DocumentVersion,
    code: RejectionCode,
    actor: uuid.UUID | None,
    detail: str | None = None,
) -> Completion:
    with session.begin():
        result = session.execute(
            update(DocumentVersion)
            .where(DocumentVersion.id == version.id, DocumentVersion.status == "pending_upload")
            .values(status="rejected", rejection_code=code.value)
            .returning(DocumentVersion.id)
        )
        if result.first() is not None:
            _audit(
                session,
                version,
                actor,
                "document_version.rejected",
                {"code": code.value, **({"detail": detail} if detail else {})},
            )
    _delete_quietly(storage, version.object_key)
    session.refresh(version)
    return Completion(version=version, rejection=code)


def _delete_quietly(storage: ObjectStorage, key: str) -> None:
    try:
        storage.delete(key)
    except StorageError:
        # The object stays private and no ready version points at it.
        logger.warning("could not delete rejected upload object", extra={"object_key": key})


def complete_upload(
    session: Session,
    storage: ObjectStorage,
    scanner: Scanner,
    settings: Settings,
    *,
    workspace_id: uuid.UUID,
    user_id: uuid.UUID,
    version_id: uuid.UUID,
) -> Completion:
    """Check the stored file and release the version for processing if it passes.

    Safe to call again: a ready or rejected version returns its final state, and
    a version that could not be decided (``UploadNotReadyError``) stays pending.
    """
    with session.begin():
        _require_role(session, workspace_id, user_id, UPLOAD_ROLES)
        version = session.scalars(
            select(DocumentVersion).where(
                DocumentVersion.id == version_id, DocumentVersion.workspace_id == workspace_id
            )
        ).first()
        if version is None:
            raise NotFoundError
    if version.status in {"ready", "rejected"}:
        rejection = RejectionCode(version.rejection_code) if version.rejection_code else None
        return Completion(version=version, rejection=rejection)
    if version.status == "expired" or (
        version.upload_expires_at is not None and version.upload_expires_at < datetime.now(UTC)
    ):
        raise UploadExpiredError

    key = version.object_key
    try:
        stored_size = storage.size(key)
    except ObjectNotFoundError:
        raise UploadNotReadyError(
            RejectionCode.FILE_MISSING, REJECTION_MESSAGES[RejectionCode.FILE_MISSING]
        ) from None
    except StorageError:
        raise UploadNotReadyError(
            "storage_unavailable", "File storage is unavailable. Try again shortly."
        ) from None

    if stored_size > settings.upload_max_bytes:
        return _reject(session, storage, version, RejectionCode.TOO_LARGE, user_id)
    if stored_size != version.size_bytes:
        return _reject(session, storage, version, RejectionCode.SIZE_MISMATCH, user_id)
    try:
        data = storage.read(key, max_bytes=settings.upload_max_bytes)
    except ObjectNotFoundError:
        raise UploadNotReadyError(
            RejectionCode.FILE_MISSING, REJECTION_MESSAGES[RejectionCode.FILE_MISSING]
        ) from None
    except StorageError:
        raise UploadNotReadyError(
            "storage_unavailable", "File storage is unavailable. Try again shortly."
        ) from None
    if len(data) > settings.upload_max_bytes:
        return _reject(session, storage, version, RejectionCode.TOO_LARGE, user_id)
    if len(data) != version.size_bytes:
        return _reject(session, storage, version, RejectionCode.SIZE_MISMATCH, user_id)

    problem = check_pdf(data)
    if problem is not None:
        return _reject(session, storage, version, problem, user_id)

    # Scan last: it is the slowest check and only runs on well-formed PDFs.
    try:
        scan = scanner.scan(data)
    except ScannerUnavailableError:
        raise UploadNotReadyError(
            "scanner_unavailable", "The security scan is unavailable. Try again shortly."
        ) from None
    if not scan.clean:
        logger.warning("upload rejected by scanner", extra={"version_id": str(version.id)})
        return _reject(
            session, storage, version, RejectionCode.INFECTED, user_id, detail=scan.signature
        )

    digest = hashlib.sha256(data).hexdigest()
    with session.begin():
        result = session.execute(
            update(DocumentVersion)
            .where(DocumentVersion.id == version.id, DocumentVersion.status == "pending_upload")
            .values(status="ready", sha256=digest, size_bytes=len(data), upload_expires_at=None)
            .returning(DocumentVersion.id)
        )
        if result.first() is not None:
            _audit(session, version, user_id, "document_version.ready", {"sha256": digest})
    session.refresh(version)
    return Completion(version=version, rejection=None)


def download_url(
    session: Session,
    storage: ObjectStorage,
    settings: Settings,
    *,
    workspace_id: uuid.UUID,
    user_id: uuid.UUID,
    version_id: uuid.UUID,
) -> tuple[str, int]:
    with session.begin():
        _require_role(session, workspace_id, user_id, DOWNLOAD_ROLES)
        version = session.scalars(
            select(DocumentVersion).where(
                DocumentVersion.id == version_id, DocumentVersion.workspace_id == workspace_id
            )
        ).first()
        if version is None:
            raise NotFoundError
        if version.status != "ready":
            raise DownloadUnavailableError
        _audit(session, version, user_id, "document_version.downloaded", {})
    expires = min(settings.upload_url_expiry_seconds, 300)
    url = storage.presign_download(
        version.object_key, filename=version.original_filename, expires_in=expires
    )
    return url, expires


def expire_stale_uploads(
    session: Session, storage: ObjectStorage, *, now: datetime | None = None
) -> int:
    """Expire uploads never completed and delete their objects. Returns the count."""
    cutoff = now or datetime.now(UTC)
    with session.begin():
        stale = session.scalars(
            select(DocumentVersion)
            .where(
                DocumentVersion.status == "pending_upload",
                DocumentVersion.upload_expires_at < cutoff,
            )
            .limit(EXPIRE_BATCH_SIZE)
            .with_for_update(skip_locked=True)
        ).all()
        for version in stale:
            version.status = "expired"
            _audit(session, version, None, "document_version.expired", {})
        keys = [v.object_key for v in stale]
    for key in keys:
        _delete_quietly(storage, key)
    return len(keys)
