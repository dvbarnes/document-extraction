"""HTTP endpoints for projects (workspaces the signed-in user belongs to).

The caller is identified only by ``get_current_user_id``; the client never sends
a user or workspace ID in a body, query or header.
"""

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, StringConstraints, field_validator
from sqlalchemy.orm import Session

from app.auth import get_current_user_id
from app.db import get_session
from app.projects import service

router = APIRouter(prefix="/projects", tags=["projects"])

UNAUTHENTICATED: dict[int | str, dict[str, Any]] = {
    status.HTTP_401_UNAUTHORIZED: {"description": "Not signed in"}
}
NOT_FOUND = HTTPException(
    status_code=status.HTTP_404_NOT_FOUND,
    detail={"code": "not_found", "message": "Project not found."},
)

CurrentUser = Annotated[uuid.UUID, Depends(get_current_user_id)]
DbSession = Annotated[Session, Depends(get_session)]


class ProjectView(BaseModel):
    id: uuid.UUID
    name: str
    description: str | None
    role: str
    created_at: datetime
    updated_at: datetime


class ProjectList(BaseModel):
    items: list[ProjectView]
    next_cursor: str | None


class CreateProjectRequest(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    description: Annotated[
        str | None, StringConstraints(strip_whitespace=True, max_length=1000)
    ] = None

    @field_validator("description")
    @classmethod
    def empty_description_is_none(cls, value: str | None) -> str | None:
        return value or None


@router.get("", responses=UNAUTHENTICATED)
def list_projects(
    user_id: CurrentUser,
    session: DbSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: str | None = None,
) -> ProjectList:
    try:
        page = service.list_projects(session, user_id, limit=limit, cursor=cursor)
    except service.InvalidCursorError:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"code": "invalid_cursor", "message": "The cursor is not valid."},
        ) from None
    return ProjectList(
        items=[ProjectView(**vars(row)) for row in page.items], next_cursor=page.next_cursor
    )


@router.post("", status_code=status.HTTP_201_CREATED, responses=UNAUTHENTICATED)
def create_project(
    body: CreateProjectRequest, user_id: CurrentUser, session: DbSession
) -> ProjectView:
    row = service.create_project(session, user_id, name=body.name, description=body.description)
    return ProjectView(**vars(row))


@router.get("/{project_id}", responses=UNAUTHENTICATED)
def get_project(project_id: str, user_id: CurrentUser, session: DbSession) -> ProjectView:
    try:
        parsed = uuid.UUID(project_id)
    except ValueError:
        raise NOT_FOUND from None
    row = service.get_project(session, user_id, parsed)
    if row is None:
        raise NOT_FOUND
    return ProjectView(**vars(row))
