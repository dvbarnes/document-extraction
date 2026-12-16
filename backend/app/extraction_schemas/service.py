"""Extraction schemas and their immutable versions.

Every function is scoped to a project the caller belongs to. Reading is open to
every role; writing needs ``EDITOR_ROLES``. Anything the caller may not access
raises ``NotFoundError``. An edit never changes a version row: it appends the
next ``version_number``.
"""

import base64
import binascii
import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import func, select, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.extraction_schemas.validation import FieldError, build_definition, validate_fields
from app.models import (
    AuditEvent,
    ExtractionSchema,
    ExtractionSchemaVersion,
    Workspace,
    WorkspaceMembership,
)

EDITOR_ROLES = ("owner", "admin")


class NotFoundError(Exception):
    pass


class InvalidCursorError(Exception):
    pass


class NameTakenError(Exception):
    pass


class VersionConflictError(Exception):
    def __init__(self, latest_version_number: int) -> None:
        self.latest_version_number = latest_version_number


class ValidationFailedError(Exception):
    def __init__(self, errors: list[FieldError]) -> None:
        self.errors = errors


@dataclass(frozen=True)
class VersionRow:
    id: uuid.UUID
    version_number: int
    fields: list[dict[str, Any]]
    created_at: datetime


@dataclass(frozen=True)
class SchemaRow:
    id: uuid.UUID
    name: str
    created_at: datetime
    updated_at: datetime
    latest_version: VersionRow


@dataclass(frozen=True)
class SchemaSummary:
    id: uuid.UUID
    name: str
    latest_version_number: int
    field_count: int
    updated_at: datetime


@dataclass(frozen=True)
class Page[T]:
    items: list[T]
    next_cursor: str | None


def encode_cursor(timestamp: datetime, item_id: uuid.UUID) -> str:
    return (
        base64.urlsafe_b64encode(f"{timestamp.isoformat()}|{item_id}".encode()).decode().rstrip("=")
    )


def decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        raw_time, raw_id = base64.urlsafe_b64decode(padded.encode()).decode().split("|")
        parsed = datetime.fromisoformat(raw_time)
        if parsed.tzinfo is None:
            raise ValueError("timestamp needs a time zone")
        return parsed, uuid.UUID(raw_id)
    except (ValueError, binascii.Error, UnicodeDecodeError) as error:
        raise InvalidCursorError from error


def _role(session: Session, user_id: uuid.UUID, project_id: uuid.UUID) -> str:
    role = session.scalar(
        select(WorkspaceMembership.role)
        .join(Workspace, Workspace.id == WorkspaceMembership.workspace_id)
        .where(
            WorkspaceMembership.user_id == user_id,
            Workspace.id == project_id,
            Workspace.deleted_at.is_(None),
        )
    )
    if role is None:
        raise NotFoundError
    return role


def _editor(session: Session, user_id: uuid.UUID, project_id: uuid.UUID) -> None:
    # A read-only member gets the same answer as a stranger, so nothing leaks.
    if _role(session, user_id, project_id) not in EDITOR_ROLES:
        raise NotFoundError


def _version_row(version: ExtractionSchemaVersion) -> VersionRow:
    return VersionRow(
        id=version.id,
        version_number=version.version_number,
        fields=list(version.definition["fields"]),
        created_at=version.created_at,
    )


def _latest(session: Session, schema_id: uuid.UUID) -> ExtractionSchemaVersion:
    return session.execute(
        select(ExtractionSchemaVersion)
        .where(ExtractionSchemaVersion.schema_id == schema_id)
        .order_by(ExtractionSchemaVersion.version_number.desc())
        .limit(1)
    ).scalar_one()


def _schema_row(schema: ExtractionSchema, version: ExtractionSchemaVersion) -> SchemaRow:
    return SchemaRow(
        id=schema.id,
        name=schema.name,
        created_at=schema.created_at,
        updated_at=schema.updated_at,
        latest_version=_version_row(version),
    )


def _audit(
    session: Session,
    schema: ExtractionSchema,
    user_id: uuid.UUID,
    action: str,
    details: dict[str, Any],
) -> None:
    session.add(
        AuditEvent(
            workspace_id=schema.workspace_id,
            actor_user_id=user_id,
            action=action,
            target_type="extraction_schema",
            target_id=schema.id,
            details=details,
        )
    )


def _validated(
    fields: list[dict[str, Any]], extra_errors: list[FieldError] | None
) -> dict[str, Any]:
    errors = [*(extra_errors or []), *validate_fields(fields)]
    if errors:
        raise ValidationFailedError(errors)
    return build_definition(fields)


def create_schema(
    session: Session,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    *,
    name: str,
    fields: list[dict[str, Any]],
    extra_errors: list[FieldError] | None = None,
) -> SchemaRow:
    """Create a schema with version 1, plus audit events, in one transaction."""
    try:
        with session.begin():
            _editor(session, user_id, project_id)
            definition = _validated(fields, extra_errors)
            schema = ExtractionSchema(workspace_id=project_id, name=name, created_by_id=user_id)
            session.add(schema)
            session.flush()
            version = ExtractionSchemaVersion(
                workspace_id=project_id,
                schema_id=schema.id,
                version_number=1,
                definition=definition,
                created_by_id=user_id,
            )
            session.add(version)
            _audit(session, schema, user_id, "schema.created", {"name": name})
            _audit(
                session,
                schema,
                user_id,
                "schema.version_created",
                {"version_number": 1, "field_count": len(fields)},
            )
            session.flush()
            session.refresh(schema)
            session.refresh(version)
            return _schema_row(schema, version)
    except IntegrityError as error:
        if "uq_extraction_schemas_workspace_id_name" in str(error.orig):
            raise NameTakenError from error
        raise


def _get(
    session: Session, project_id: uuid.UUID, schema_id: uuid.UUID, *, lock: bool = False
) -> ExtractionSchema:
    statement = select(ExtractionSchema).where(
        ExtractionSchema.id == schema_id, ExtractionSchema.workspace_id == project_id
    )
    if lock:
        statement = statement.with_for_update()
    schema = session.execute(statement).scalar_one_or_none()
    if schema is None:
        raise NotFoundError
    return schema


def get_schema(
    session: Session, user_id: uuid.UUID, project_id: uuid.UUID, schema_id: uuid.UUID
) -> SchemaRow:
    with session.begin():
        _role(session, user_id, project_id)
        schema = _get(session, project_id, schema_id)
        return _schema_row(schema, _latest(session, schema.id))


def list_schemas(
    session: Session, user_id: uuid.UUID, project_id: uuid.UUID, *, limit: int, cursor: str | None
) -> Page[SchemaSummary]:
    with session.begin():
        _role(session, user_id, project_id)
        latest = (
            select(
                ExtractionSchemaVersion.schema_id,
                func.max(ExtractionSchemaVersion.version_number).label("number"),
            )
            .where(ExtractionSchemaVersion.workspace_id == project_id)
            .group_by(ExtractionSchemaVersion.schema_id)
            .subquery()
        )
        statement = (
            select(ExtractionSchema, ExtractionSchemaVersion)
            .join(latest, latest.c.schema_id == ExtractionSchema.id)
            .join(
                ExtractionSchemaVersion,
                (ExtractionSchemaVersion.schema_id == ExtractionSchema.id)
                & (ExtractionSchemaVersion.version_number == latest.c.number),
            )
            .where(ExtractionSchema.workspace_id == project_id)
            .order_by(ExtractionSchema.updated_at.desc(), ExtractionSchema.id.desc())
            .limit(limit + 1)
        )
        if cursor is not None:
            after_at, after_id = decode_cursor(cursor)
            statement = statement.where(
                tuple_(ExtractionSchema.updated_at, ExtractionSchema.id)
                < tuple_(after_at, after_id)
            )
        rows = session.execute(statement).all()
        page = rows[:limit]
        next_cursor = None
        if len(rows) > limit:
            last = page[-1][0]
            next_cursor = encode_cursor(last.updated_at, last.id)
        return Page(
            [
                SchemaSummary(
                    id=schema.id,
                    name=schema.name,
                    latest_version_number=version.version_number,
                    field_count=len(version.definition["fields"]),
                    updated_at=schema.updated_at,
                )
                for schema, version in page
            ],
            next_cursor,
        )


def list_versions(
    session: Session,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    schema_id: uuid.UUID,
    *,
    limit: int,
    cursor: str | None,
) -> Page[VersionRow]:
    """Versions, newest first. The cursor is the last version number seen."""
    with session.begin():
        _role(session, user_id, project_id)
        _get(session, project_id, schema_id)
        statement = (
            select(ExtractionSchemaVersion)
            .where(ExtractionSchemaVersion.schema_id == schema_id)
            .order_by(ExtractionSchemaVersion.version_number.desc())
            .limit(limit + 1)
        )
        if cursor is not None:
            try:
                after = int(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
            except (ValueError, binascii.Error):
                raise InvalidCursorError from None
            statement = statement.where(ExtractionSchemaVersion.version_number < after)
        rows = list(session.scalars(statement))
        page = rows[:limit]
        next_cursor = None
        if len(rows) > limit:
            next_cursor = (
                base64.urlsafe_b64encode(str(page[-1].version_number).encode()).decode().rstrip("=")
            )
        return Page([_version_row(v) for v in page], next_cursor)


def get_version(
    session: Session,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    schema_id: uuid.UUID,
    version_number: int,
) -> VersionRow:
    with session.begin():
        _role(session, user_id, project_id)
        _get(session, project_id, schema_id)
        version = session.scalar(
            select(ExtractionSchemaVersion).where(
                ExtractionSchemaVersion.schema_id == schema_id,
                ExtractionSchemaVersion.version_number == version_number,
            )
        )
        if version is None:
            raise NotFoundError
        return _version_row(version)


def update_schema(
    session: Session,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    schema_id: uuid.UUID,
    *,
    base_version_number: int,
    name: str | None,
    fields: list[dict[str, Any]],
    extra_errors: list[FieldError] | None = None,
) -> SchemaRow:
    """Save an edit as a new version.

    The schema row is locked, so two concurrent edits cannot take the same
    version number. An edit based on an older version raises
    ``VersionConflictError``. Saving unchanged fields creates no version.
    """
    try:
        with session.begin():
            _editor(session, user_id, project_id)
            definition = _validated(fields, extra_errors)
            schema = _get(session, project_id, schema_id, lock=True)
            latest = _latest(session, schema.id)
            if latest.version_number != base_version_number:
                raise VersionConflictError(latest.version_number)
            if name is not None and name != schema.name:
                _audit(
                    session,
                    schema,
                    user_id,
                    "schema.renamed",
                    {"from": schema.name, "to": name},
                )
                schema.name = name
                session.flush()
            if definition != latest.definition:
                latest = ExtractionSchemaVersion(
                    workspace_id=project_id,
                    schema_id=schema.id,
                    version_number=latest.version_number + 1,
                    definition=definition,
                    created_by_id=user_id,
                )
                session.add(latest)
                _audit(
                    session,
                    schema,
                    user_id,
                    "schema.version_created",
                    {"version_number": latest.version_number, "field_count": len(fields)},
                )
                schema.updated_at = func.now()
            session.flush()
            session.refresh(schema)
            session.refresh(latest)
            return _schema_row(schema, latest)
    except IntegrityError as error:
        if "uq_extraction_schemas_workspace_id_name" in str(error.orig):
            raise NameTakenError from error
        raise
