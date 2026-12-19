"""HTTP endpoints for the extraction schemas of a project.

The caller comes from ``get_current_user_id`` and the workspace from the project
in the path. Anything the caller may not access, including a write by a
read-only member, is a ``404 not_found``.
"""

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.auth import get_current_user_id
from app.db import get_session
from app.extraction_schemas import service
from app.extraction_schemas.validation import MAX_NAME, FieldError

router = APIRouter(prefix="/projects/{project_id}/schemas", tags=["schemas"])

CurrentUser = Annotated[uuid.UUID, Depends(get_current_user_id)]
DbSession = Annotated[Session, Depends(get_session)]

RESPONSES: dict[int | str, dict[str, Any]] = {
    status.HTTP_401_UNAUTHORIZED: {"description": "Not signed in"},
    status.HTTP_404_NOT_FOUND: {"description": "Missing, or the caller may not do this"},
}
WRITE_RESPONSES: dict[int | str, dict[str, Any]] = {
    **RESPONSES,
    status.HTTP_409_CONFLICT: {"description": "schema_name_taken or version_conflict"},
    status.HTTP_422_UNPROCESSABLE_CONTENT: {
        "description": "validation_failed, with field-specific errors"
    },
}


class FieldInput(BaseModel):
    """A field as sent by the editor. ``id`` is set for existing fields only."""

    id: uuid.UUID | None = None
    display_name: str = Field(default="", max_length=1000)
    instructions: str = Field(default="", max_length=10000)
    type: str = Field(max_length=50)
    required: bool = False
    # Strings only: the most characters a value may have. None means unrestricted.
    max_length: int | None = None


class FieldView(FieldInput):
    """A saved field. ``id`` is assigned by the server and never changes."""

    id: uuid.UUID


class VersionView(BaseModel):
    id: uuid.UUID
    version_number: int
    fields: list[FieldView]
    created_at: datetime


class SchemaView(BaseModel):
    id: uuid.UUID
    name: str
    created_at: datetime
    updated_at: datetime
    latest_version: VersionView


class SchemaSummaryView(BaseModel):
    id: uuid.UUID
    name: str
    latest_version_number: int
    field_count: int
    updated_at: datetime


class SchemaList(BaseModel):
    items: list[SchemaSummaryView]
    next_cursor: str | None


class VersionList(BaseModel):
    items: list[VersionView]
    next_cursor: str | None


class CreateSchemaRequest(BaseModel):
    name: str = Field(max_length=200)
    fields: list[FieldInput] = Field(max_length=1000)


class UpdateSchemaRequest(BaseModel):
    base_version_number: int = Field(ge=1)
    name: str | None = Field(default=None, max_length=200)
    fields: list[FieldInput] = Field(max_length=1000)


def _error(status_code: int, code: str, message: str, **extra: Any) -> HTTPException:
    return HTTPException(status_code, {"code": code, "message": message, **extra})


def _not_found() -> HTTPException:
    return _error(status.HTTP_404_NOT_FOUND, "not_found", "Not found.")


def _uuid(value: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError:
        raise _not_found() from None


def _version(row: service.VersionRow) -> VersionView:
    return VersionView(
        id=row.id,
        version_number=row.version_number,
        fields=[FieldView(**f) for f in row.fields],
        created_at=row.created_at,
    )


def _schema(row: service.SchemaRow) -> SchemaView:
    return SchemaView(
        id=row.id,
        name=row.name,
        created_at=row.created_at,
        updated_at=row.updated_at,
        latest_version=_version(row.latest_version),
    )


def _name_errors(name: str) -> list[FieldError]:
    if not name.strip():
        return [FieldError("name", "required", "Enter a name.")]
    if len(name) > MAX_NAME:
        return [FieldError("name", "too_long", f"At most {MAX_NAME} characters.")]
    return []


def _invalid(errors: list[FieldError]) -> HTTPException:
    return _error(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "validation_failed",
        "The schema is not valid.",
        errors=[{"path": e.path, "code": e.code, "message": e.message} for e in errors],
    )


def _bad_cursor() -> HTTPException:
    return _error(
        status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid_cursor", "The cursor is not valid."
    )


def _field_dicts(fields: list[FieldInput]) -> list[dict[str, Any]]:
    result = []
    for field in fields:
        # JSON mode stores the id as a string, the same as the saved definition.
        item = field.model_dump(mode="json")
        item["display_name"] = item["display_name"].strip()
        result.append(item)
    return result


@router.post("", status_code=status.HTTP_201_CREATED, responses=WRITE_RESPONSES)
def create_schema(
    project_id: str, body: CreateSchemaRequest, user_id: CurrentUser, session: DbSession
) -> SchemaView:
    """Create a schema and its version 1. Owners and admins only."""
    name = body.name.strip()
    try:
        row = service.create_schema(
            session,
            user_id,
            _uuid(project_id),
            name=name,
            fields=_field_dicts(body.fields),
            extra_errors=_name_errors(name),
        )
    except service.NotFoundError:
        raise _not_found() from None
    except service.ValidationFailedError as error:
        raise _invalid(error.errors) from None
    except service.NameTakenError:
        raise _error(
            status.HTTP_409_CONFLICT,
            "schema_name_taken",
            "A schema with this name already exists.",
        ) from None
    return _schema(row)


@router.get("", responses=RESPONSES)
def list_schemas(
    project_id: str,
    user_id: CurrentUser,
    session: DbSession,
    q: Annotated[str | None, Query(max_length=200)] = None,
    sort: Literal["updated_at", "name", "version", "fields"] = "updated_at",
    order: Literal["asc", "desc"] | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: str | None = None,
) -> SchemaList:
    """Schemas of a project, each with its latest version.

    ``q`` matches part of the name, ignoring case. ``sort`` defaults to the most
    recently updated first; ``order`` defaults to A to Z for names and to
    descending otherwise. A cursor only works with the query that produced it.
    """
    try:
        page = service.list_schemas(
            session,
            user_id,
            _uuid(project_id),
            q=(q.strip() or None) if q else None,
            sort=sort,
            order=order,
            limit=limit,
            cursor=cursor,
        )
    except service.NotFoundError:
        raise _not_found() from None
    except service.InvalidCursorError:
        raise _bad_cursor() from None
    return SchemaList(
        items=[SchemaSummaryView(**vars(i)) for i in page.items], next_cursor=page.next_cursor
    )


@router.get("/{schema_id}", responses=RESPONSES)
def get_schema(
    project_id: str, schema_id: str, user_id: CurrentUser, session: DbSession
) -> SchemaView:
    try:
        return _schema(service.get_schema(session, user_id, _uuid(project_id), _uuid(schema_id)))
    except service.NotFoundError:
        raise _not_found() from None


@router.put("/{schema_id}", responses=WRITE_RESPONSES)
def update_schema(
    project_id: str,
    schema_id: str,
    body: UpdateSchemaRequest,
    user_id: CurrentUser,
    session: DbSession,
) -> SchemaView:
    """Save an edit as a new version. Owners and admins only.

    ``base_version_number`` must be the version the editor loaded. If someone
    saved in the meantime the answer is ``409 version_conflict``. Saving
    unchanged fields returns the current version without creating one.
    """
    name = body.name.strip() if body.name is not None else None
    try:
        row = service.update_schema(
            session,
            user_id,
            _uuid(project_id),
            _uuid(schema_id),
            base_version_number=body.base_version_number,
            name=name,
            fields=_field_dicts(body.fields),
            extra_errors=_name_errors(name) if name is not None else [],
        )
    except service.NotFoundError:
        raise _not_found() from None
    except service.ValidationFailedError as error:
        raise _invalid(error.errors) from None
    except service.NameTakenError:
        raise _error(
            status.HTTP_409_CONFLICT,
            "schema_name_taken",
            "A schema with this name already exists.",
        ) from None
    except service.VersionConflictError as error:
        raise _error(
            status.HTTP_409_CONFLICT,
            "version_conflict",
            "The schema was changed by someone else. Reload and try again.",
            latest_version_number=error.latest_version_number,
        ) from None
    return _schema(row)


@router.delete(
    "/{schema_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses={
        **RESPONSES,
        status.HTTP_409_CONFLICT: {"description": "schema_in_use: an extraction run used it"},
    },
)
def delete_schema(
    project_id: str, schema_id: str, user_id: CurrentUser, session: DbSession
) -> Response:
    """Permanently delete a schema and all its versions. Owners and admins only.

    A schema that an extraction run has used is kept (``409 schema_in_use``),
    so every run can still show the fields it extracted.
    """
    try:
        service.delete_schema(session, user_id, _uuid(project_id), _uuid(schema_id))
    except service.NotFoundError:
        raise _not_found() from None
    except service.SchemaInUseError:
        raise _error(
            status.HTTP_409_CONFLICT,
            "schema_in_use",
            "This schema has been used for extractions and can't be deleted.",
        ) from None
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{schema_id}/versions", responses=RESPONSES)
def list_versions(
    project_id: str,
    schema_id: str,
    user_id: CurrentUser,
    session: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: str | None = None,
) -> VersionList:
    try:
        page = service.list_versions(
            session, user_id, _uuid(project_id), _uuid(schema_id), limit=limit, cursor=cursor
        )
    except service.NotFoundError:
        raise _not_found() from None
    except service.InvalidCursorError:
        raise _bad_cursor() from None
    return VersionList(items=[_version(v) for v in page.items], next_cursor=page.next_cursor)


@router.get("/{schema_id}/versions/{version_number}", responses=RESPONSES)
def get_version(
    project_id: str, schema_id: str, version_number: int, user_id: CurrentUser, session: DbSession
) -> VersionView:
    try:
        return _version(
            service.get_version(
                session, user_id, _uuid(project_id), _uuid(schema_id), version_number
            )
        )
    except service.NotFoundError:
        raise _not_found() from None
