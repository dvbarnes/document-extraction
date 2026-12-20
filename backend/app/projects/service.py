"""Projects are workspaces. Every query is scoped to the caller's memberships."""

import base64
import binascii
import json
import re
import secrets
import uuid
from dataclasses import dataclass
from datetime import datetime
from enum import Enum
from typing import Any

from sqlalchemy import func, select, tuple_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.documents.service import escape_like
from app.models import AuditEvent, Workspace, WorkspaceMembership

SLUG_MAX_LENGTH = 100
SLUG_ATTEMPTS = 5


class InvalidCursorError(Exception):
    pass


class DeleteResult(Enum):
    DELETED = "deleted"
    NOT_FOUND = "not_found"
    FORBIDDEN = "forbidden"


EDITOR_ROLES = ("owner", "admin")


class ProjectNotFoundError(Exception):
    pass


class ProjectForbiddenError(Exception):
    pass


# Marks a field the caller did not send, so "leave unchanged" differs from null.
UNSET: object = object()


@dataclass(frozen=True)
class ProjectRow:
    id: uuid.UUID
    name: str
    description: str | None
    role: str
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class ProjectPage:
    items: list[ProjectRow]
    next_cursor: str | None


PROJECT_SORTS = ("created_at", "name", "updated_at")
ROLES = ("owner", "admin", "reviewer", "viewer")


class InvalidRoleError(Exception):
    pass


def parse_roles(raw: str | None) -> list[str]:
    """Split a comma-separated role filter. An unknown role raises InvalidRoleError."""
    if not raw:
        return []
    values = sorted({part.strip() for part in raw.split(",") if part.strip()})
    if any(value not in ROLES for value in values):
        raise InvalidRoleError
    return values


def _list_cursor(
    sort: str, order: str, q: str | None, roles: list[str], value: Any, row_id: uuid.UUID
) -> str:
    if isinstance(value, datetime):
        value = value.isoformat()
    raw = json.dumps({"s": sort, "o": order, "q": q, "r": roles, "v": value, "i": str(row_id)})
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def _read_list_cursor(
    cursor: str, sort: str, order: str, q: str | None, roles: list[str]
) -> tuple[Any, uuid.UUID]:
    """Decode a list cursor. One made for another sort or filter is refused."""
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode()).decode())
        if (data["s"], data["o"], data["q"], data["r"]) != (sort, order, q, roles):
            raise ValueError("cursor belongs to a different query")
        value = data["v"]
        if sort == "name":
            if not isinstance(value, str):
                raise ValueError("name must be text")
        else:
            value = datetime.fromisoformat(value)
            if value.tzinfo is None:
                raise ValueError("timestamp needs a time zone")
        return value, uuid.UUID(data["i"])
    except (ValueError, KeyError, TypeError, binascii.Error, UnicodeDecodeError) as error:
        raise InvalidCursorError from error


def make_slug(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:SLUG_MAX_LENGTH].strip("-")
    return slug or "project"


def _row(workspace: Workspace, role: str) -> ProjectRow:
    return ProjectRow(
        id=workspace.id,
        name=workspace.name,
        description=workspace.description,
        role=role,
        created_at=workspace.created_at,
        updated_at=workspace.updated_at,
    )


def list_projects(
    session: Session,
    user_id: uuid.UUID,
    *,
    q: str | None = None,
    roles: list[str] | None = None,
    sort: str = "created_at",
    order: str | None = None,
    limit: int,
    cursor: str | None,
) -> ProjectPage:
    """Projects the user belongs to, filtered by name and role, and sorted.

    Names sort A to Z by default, timestamps newest first.
    """
    direction = order or ("asc" if sort == "name" else "desc")
    roles = sorted(set(roles or []))
    key = {
        "created_at": Workspace.created_at,
        "name": Workspace.name,
        "updated_at": Workspace.updated_at,
    }[sort]
    statement = (
        select(Workspace, WorkspaceMembership.role, key.label("sort_value"))
        .join(WorkspaceMembership, WorkspaceMembership.workspace_id == Workspace.id)
        .where(WorkspaceMembership.user_id == user_id, Workspace.deleted_at.is_(None))
    )
    if q:
        statement = statement.where(Workspace.name.ilike(f"%{escape_like(q)}%", escape="\\"))
    if roles:
        statement = statement.where(WorkspaceMembership.role.in_(roles))
    if cursor is not None:
        after_value, after_id = _read_list_cursor(cursor, sort, direction, q, roles)
        pair = tuple_(key, Workspace.id)
        after = tuple_(after_value, after_id)
        statement = statement.where(pair < after if direction == "desc" else pair > after)
    if direction == "desc":
        statement = statement.order_by(key.desc(), Workspace.id.desc())
    else:
        statement = statement.order_by(key.asc(), Workspace.id.asc())
    rows = session.execute(statement.limit(limit + 1)).all()
    page = rows[:limit]
    next_cursor = None
    if len(rows) > limit:
        last = page[-1]
        next_cursor = _list_cursor(sort, direction, q, roles, last.sort_value, last[0].id)
    return ProjectPage([_row(w, role) for w, role, _ in page], next_cursor)


def get_project(session: Session, user_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None:
    """None when the project does not exist or the user is not a member."""
    result = session.execute(
        select(Workspace, WorkspaceMembership.role)
        .join(WorkspaceMembership, WorkspaceMembership.workspace_id == Workspace.id)
        .where(
            WorkspaceMembership.user_id == user_id,
            Workspace.id == project_id,
            Workspace.deleted_at.is_(None),
        )
    ).first()
    return _row(*result) if result else None


def update_project(
    session: Session,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    *,
    name: str | object = UNSET,
    description: str | None | object = UNSET,
) -> ProjectRow:
    """Change a project's name and/or description. Owners and admins only.

    Fields left as ``UNSET`` are not changed. The update and a
    ``workspace.updated`` audit event naming the changed fields commit together.
    Sending the current values changes nothing and writes no audit event.
    """
    with session.begin():
        result = session.execute(
            select(Workspace, WorkspaceMembership.role)
            .join(WorkspaceMembership, WorkspaceMembership.workspace_id == Workspace.id)
            .where(
                WorkspaceMembership.user_id == user_id,
                Workspace.id == project_id,
                Workspace.deleted_at.is_(None),
            )
            .with_for_update(of=Workspace)
        ).first()
        if result is None:
            raise ProjectNotFoundError
        workspace, role = result
        if role not in EDITOR_ROLES:
            raise ProjectForbiddenError

        changed: list[str] = []
        if name is not UNSET and name != workspace.name:
            workspace.name = str(name)
            changed.append("name")
        if description is not UNSET and description != workspace.description:
            workspace.description = description if isinstance(description, str) else None
            changed.append("description")
        if changed:
            session.add(
                AuditEvent(
                    workspace_id=workspace.id,
                    actor_user_id=user_id,
                    action="workspace.updated",
                    target_type="workspace",
                    target_id=workspace.id,
                    details={"changed": changed},
                )
            )
            session.flush()
            session.refresh(workspace)
        return _row(workspace, role)


def delete_project(session: Session, user_id: uuid.UUID, project_id: uuid.UUID) -> DeleteResult:
    """Soft-delete a project. Only its owner may do this.

    Marks the workspace deleted and writes a ``workspace.deleted`` audit event in
    one transaction. The conditional update makes concurrent deletes safe: only
    one of them succeeds and the others see ``NOT_FOUND``.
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
        if role is None:
            return DeleteResult.NOT_FOUND
        if role != "owner":
            return DeleteResult.FORBIDDEN
        deleted = session.execute(
            update(Workspace)
            .where(Workspace.id == project_id, Workspace.deleted_at.is_(None))
            .values(deleted_at=func.now())
            .returning(Workspace.id)
        ).first()
        if deleted is None:
            return DeleteResult.NOT_FOUND
        session.add(
            AuditEvent(
                workspace_id=project_id,
                actor_user_id=user_id,
                action="workspace.deleted",
                target_type="workspace",
                target_id=project_id,
            )
        )
    return DeleteResult.DELETED


def create_project(
    session: Session, user_id: uuid.UUID, *, name: str, description: str | None
) -> ProjectRow:
    """Insert the workspace, owner membership and audit event in one transaction."""
    base_slug = make_slug(name)
    for attempt in range(SLUG_ATTEMPTS):
        slug = base_slug
        if attempt:
            suffix = secrets.token_hex(3)
            slug = f"{base_slug[: SLUG_MAX_LENGTH - len(suffix) - 1]}-{suffix}"
        try:
            with session.begin():
                workspace = Workspace(name=name, slug=slug, description=description)
                session.add(workspace)
                session.flush()
                session.add(
                    WorkspaceMembership(workspace_id=workspace.id, user_id=user_id, role="owner")
                )
                session.add(
                    AuditEvent(
                        workspace_id=workspace.id,
                        actor_user_id=user_id,
                        action="workspace.created",
                        target_type="workspace",
                        target_id=workspace.id,
                    )
                )
                session.flush()
                session.refresh(workspace)
                return _row(workspace, "owner")
        except IntegrityError as error:
            if "slug" not in str(error.orig).lower():
                raise
    raise RuntimeError("Could not generate a unique project slug")
