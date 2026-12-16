"""Projects are workspaces. Every query is scoped to the caller's memberships."""

import base64
import binascii
import re
import secrets
import uuid
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import select, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import AuditEvent, Workspace, WorkspaceMembership

SLUG_MAX_LENGTH = 100
SLUG_ATTEMPTS = 5


class InvalidCursorError(Exception):
    pass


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


def encode_cursor(created_at: datetime, project_id: uuid.UUID) -> str:
    raw = f"{created_at.isoformat()}|{project_id}"
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        created_at, project_id = base64.urlsafe_b64decode(padded.encode()).decode().split("|")
        parsed = datetime.fromisoformat(created_at)
        if parsed.tzinfo is None:
            raise ValueError("timestamp needs a time zone")
        return parsed, uuid.UUID(project_id)
    except (ValueError, binascii.Error, UnicodeDecodeError) as error:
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
    session: Session, user_id: uuid.UUID, *, limit: int, cursor: str | None
) -> ProjectPage:
    statement = (
        select(Workspace, WorkspaceMembership.role)
        .join(WorkspaceMembership, WorkspaceMembership.workspace_id == Workspace.id)
        .where(WorkspaceMembership.user_id == user_id)
        .order_by(Workspace.created_at.desc(), Workspace.id.desc())
        .limit(limit + 1)
    )
    if cursor is not None:
        after_at, after_id = decode_cursor(cursor)
        statement = statement.where(
            tuple_(Workspace.created_at, Workspace.id) < tuple_(after_at, after_id)
        )
    rows = session.execute(statement).all()
    page = rows[:limit]
    next_cursor = None
    if len(rows) > limit:
        last = page[-1][0]
        next_cursor = encode_cursor(last.created_at, last.id)
    return ProjectPage([_row(w, role) for w, role in page], next_cursor)


def get_project(session: Session, user_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None:
    """None when the project does not exist or the user is not a member."""
    result = session.execute(
        select(Workspace, WorkspaceMembership.role)
        .join(WorkspaceMembership, WorkspaceMembership.workspace_id == Workspace.id)
        .where(WorkspaceMembership.user_id == user_id, Workspace.id == project_id)
    ).first()
    return _row(*result) if result else None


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
