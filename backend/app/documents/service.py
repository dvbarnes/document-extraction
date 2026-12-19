"""Project documents: listing with search/filter/sort, and hard delete.

Uploading reuses ``app.uploads.service``. Every function takes the acting user
from the server and answers "not found" for anything the user cannot access.
Like the upload service, functions open their own transaction: pass a session
with none in progress.
"""

import base64
import binascii
import hashlib
import json
import logging
import uuid
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, time, timedelta
from typing import Any

from sqlalchemy import ColumnElement, delete, exists, or_, select, true, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import (
    VERSION_STATUSES,
    AuditEvent,
    Document,
    DocumentVersion,
    ExtractionRun,
    Workspace,
    WorkspaceMembership,
)
from app.storage import ObjectStorage, StorageError
from app.uploads.service import DOWNLOAD_ROLES
from app.uploads.validation import REJECTION_MESSAGES, RejectionCode

logger = logging.getLogger(__name__)

DELETE_ROLES = frozenset({"owner", "admin"})
SORTS = ("uploaded_at", "title", "size")
ORDERS = ("asc", "desc")


class NotFoundError(Exception):
    """Missing, in another workspace, or the caller's role does not allow it."""


class DocumentInUseError(Exception):
    """The document has extraction runs and cannot be deleted."""


class InvalidCursorError(Exception):
    pass


class InvalidStatusError(Exception):
    pass


class InvalidDateRangeError(Exception):
    pass


@dataclass(frozen=True)
class Rejection:
    code: str
    message: str


@dataclass(frozen=True)
class LatestVersion:
    id: uuid.UUID
    version_number: int
    status: str
    original_filename: str
    size_bytes: int
    rejection: Rejection | None
    created_at: datetime


@dataclass(frozen=True)
class DocumentRow:
    id: uuid.UUID
    title: str
    created_at: datetime
    latest_version: LatestVersion
    # A finished run exists, so the review page has values to show.
    review_available: bool = False


@dataclass(frozen=True)
class DocumentPage:
    items: list[DocumentRow]
    next_cursor: str | None


def require_role(
    session: Session, project_id: uuid.UUID, user_id: uuid.UUID, roles: frozenset[str]
) -> None:
    """Raise ``NotFoundError`` unless the user has one of ``roles`` in a live project.

    Opens its own transaction, so call it before the service functions that do.
    """
    with session.begin():
        role = session.scalar(
            select(WorkspaceMembership.role)
            .join(Workspace, Workspace.id == WorkspaceMembership.workspace_id)
            .where(
                WorkspaceMembership.user_id == user_id,
                Workspace.id == project_id,
                Workspace.deleted_at.is_(None),
            )
        )
    if role not in roles:
        raise NotFoundError


def parse_statuses(raw: str | None) -> list[str]:
    if raw is None or not raw.strip():
        return []
    values = sorted({part.strip() for part in raw.split(",") if part.strip()})
    if any(value not in VERSION_STATUSES for value in values):
        raise InvalidStatusError
    return values


def escape_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _filter_hash(
    q: str | None, statuses: list[str], date_from: date | None, date_to: date | None
) -> str:
    payload = json.dumps(
        [
            q,
            statuses,
            date_from.isoformat() if date_from else None,
            date_to.isoformat() if date_to else None,
        ]
    )
    return hashlib.sha256(payload.encode()).hexdigest()[:16]


def _encode_cursor(sort: str, order: str, filters: str, value: Any, row_id: uuid.UUID) -> str:
    if isinstance(value, datetime):
        value = value.isoformat()
    raw = json.dumps({"s": sort, "o": order, "f": filters, "v": value, "i": str(row_id)})
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def _decode_cursor(cursor: str, sort: str, order: str, filters: str) -> tuple[Any, uuid.UUID]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode()).decode())
        if data["s"] != sort or data["o"] != order or data["f"] != filters:
            raise ValueError("cursor belongs to a different query")
        value = data["v"]
        if sort == "uploaded_at":
            value = datetime.fromisoformat(value)
            if value.tzinfo is None:
                raise ValueError("timestamp needs a time zone")
        elif sort == "size":
            if not isinstance(value, int) or isinstance(value, bool):
                raise ValueError("size must be an integer")
        elif not isinstance(value, str):
            raise ValueError("title must be text")
        return value, uuid.UUID(data["i"])
    except (ValueError, KeyError, TypeError, binascii.Error, UnicodeDecodeError) as error:
        raise InvalidCursorError from error


def _latest_version() -> Any:
    return (
        select(DocumentVersion)
        .where(DocumentVersion.document_id == Document.id)
        .order_by(DocumentVersion.version_number.desc())
        .limit(1)
        .correlate(Document)
        .lateral("latest")
    )


def _reviewable(session: Session, document_ids: list[uuid.UUID]) -> set[uuid.UUID]:
    if not document_ids:
        return set()
    return set(
        session.scalars(
            select(DocumentVersion.document_id)
            .join(ExtractionRun, ExtractionRun.document_version_id == DocumentVersion.id)
            .where(
                DocumentVersion.document_id.in_(document_ids),
                ExtractionRun.status == "ready_for_review",
            )
            .distinct()
        )
    )


def _row(document: Document, latest: Any) -> DocumentRow:
    rejection = None
    if latest.rejection_code:
        try:
            message = REJECTION_MESSAGES[RejectionCode(latest.rejection_code)]
        except ValueError:
            message = "The file was rejected."
        rejection = Rejection(latest.rejection_code, message)
    return DocumentRow(
        id=document.id,
        title=document.title,
        created_at=document.created_at,
        latest_version=LatestVersion(
            id=latest.id,
            version_number=latest.version_number,
            status=latest.status,
            original_filename=latest.original_filename,
            size_bytes=latest.size_bytes,
            rejection=rejection,
            created_at=latest.created_at,
        ),
    )


def list_documents(
    session: Session,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    *,
    q: str | None,
    statuses: list[str],
    uploaded_from: date | None,
    uploaded_to: date | None,
    sort: str,
    order: str | None,
    limit: int,
    cursor: str | None,
) -> DocumentPage:
    if uploaded_from and uploaded_to and uploaded_from > uploaded_to:
        raise InvalidDateRangeError
    direction = order or ("asc" if sort == "title" else "desc")
    require_role(session, project_id, user_id, DOWNLOAD_ROLES)

    latest = _latest_version()
    key: ColumnElement[Any] = {
        "uploaded_at": Document.created_at,
        "title": Document.title,
        "size": latest.c.size_bytes,
    }[sort]
    statement = (
        select(Document, latest).join(latest, true()).where(Document.workspace_id == project_id)
    )
    if q:
        pattern = f"%{escape_like(q)}%"
        statement = statement.where(
            or_(
                Document.title.ilike(pattern, escape="\\"),
                latest.c.original_filename.ilike(pattern, escape="\\"),
            )
        )
    if statuses:
        statement = statement.where(latest.c.status.in_(statuses))
    if uploaded_from:
        statement = statement.where(
            Document.created_at >= datetime.combine(uploaded_from, time.min, UTC)
        )
    if uploaded_to:
        statement = statement.where(
            Document.created_at < datetime.combine(uploaded_to + timedelta(days=1), time.min, UTC)
        )

    filters = _filter_hash(q, statuses, uploaded_from, uploaded_to)
    if cursor is not None:
        after_value, after_id = _decode_cursor(cursor, sort, direction, filters)
        pair = tuple_(key, Document.id)
        after = tuple_(after_value, after_id)
        statement = statement.where(pair < after if direction == "desc" else pair > after)
    if direction == "desc":
        statement = statement.order_by(key.desc(), Document.id.desc())
    else:
        statement = statement.order_by(key.asc(), Document.id.asc())

    with session.begin():
        rows = session.execute(statement.limit(limit + 1)).all()
    page = rows[:limit]
    next_cursor = None
    if len(rows) > limit:
        last = page[-1]
        document = last[0]
        value = {
            "uploaded_at": document.created_at,
            "title": document.title,
            "size": last.size_bytes,
        }[sort]
        next_cursor = _encode_cursor(sort, direction, filters, value, document.id)
    with session.begin():
        reviewable = _reviewable(session, [r[0].id for r in page])
    return DocumentPage(
        [replace(_row(r[0], r), review_available=r[0].id in reviewable) for r in page],
        next_cursor,
    )


def get_document(session: Session, project_id: uuid.UUID, document_id: uuid.UUID) -> DocumentRow:
    """One document with its latest version. Call only after authorizing."""
    latest = _latest_version()
    # No ``begin()``: a completed upload leaves an autobegun transaction behind.
    row = session.execute(
        select(Document, latest)
        .join(latest, true())
        .where(Document.workspace_id == project_id, Document.id == document_id)
    ).first()
    if row is None:
        raise NotFoundError
    return _row(row[0], row)


def require_version(
    session: Session, project_id: uuid.UUID, document_id: uuid.UUID, version_id: uuid.UUID
) -> None:
    with session.begin():
        found = session.scalar(
            select(DocumentVersion.id).where(
                DocumentVersion.id == version_id,
                DocumentVersion.document_id == document_id,
                DocumentVersion.workspace_id == project_id,
            )
        )
    if found is None:
        raise NotFoundError


def _has_runs(session: Session, document_id: uuid.UUID) -> bool:
    return bool(
        session.scalar(
            select(
                exists().where(
                    ExtractionRun.document_version_id == DocumentVersion.id,
                    DocumentVersion.document_id == document_id,
                )
            )
        )
    )


def delete_document(
    session: Session,
    storage: ObjectStorage,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    document_id: uuid.UUID,
) -> None:
    """Hard-delete a document and its versions, then its stored files.

    Owners and admins only. Refused while any version has an extraction run.
    The rows and the ``document.deleted`` audit event commit together; storage
    deletion happens afterwards and only logs on failure.
    """
    keys: list[str] = []
    try:
        with session.begin():
            role = session.scalar(
                select(WorkspaceMembership.role)
                .join(Workspace, Workspace.id == WorkspaceMembership.workspace_id)
                .where(
                    WorkspaceMembership.user_id == user_id,
                    Workspace.id == project_id,
                    Workspace.deleted_at.is_(None),
                )
            )
            if role not in DELETE_ROLES:
                raise NotFoundError
            document = session.scalars(
                select(Document)
                .where(Document.id == document_id, Document.workspace_id == project_id)
                .with_for_update()
            ).first()
            if document is None:
                raise NotFoundError
            if _has_runs(session, document.id):
                raise DocumentInUseError
            versions = session.scalars(
                select(DocumentVersion)
                .where(DocumentVersion.document_id == document.id)
                .order_by(DocumentVersion.version_number)
            ).all()
            keys = [v.object_key for v in versions]
            details = {
                "title": document.title,
                "version_count": len(versions),
                "filenames": [v.original_filename for v in versions],
            }
            session.execute(
                delete(DocumentVersion).where(DocumentVersion.document_id == document.id)
            )
            session.execute(delete(Document).where(Document.id == document.id))
            session.add(
                AuditEvent(
                    workspace_id=project_id,
                    actor_user_id=user_id,
                    action="document.deleted",
                    target_type="document",
                    target_id=document_id,
                    details=details,
                )
            )
            session.flush()
    except IntegrityError:
        # A run was created after the check: the foreign key refused the delete.
        raise DocumentInUseError from None
    for key in keys:
        try:
            storage.delete(key)
        except StorageError:
            logger.warning("could not delete stored document", extra={"object_key": key})
