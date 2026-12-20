"""HTTP endpoints for projects (workspaces the signed-in user belongs to).

The caller is identified only by ``get_current_user_id``; the client never sends
a user or workspace ID in a body, query or header.
"""

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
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


ProjectName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
ProjectDescription = Annotated[
    str | None, StringConstraints(strip_whitespace=True, max_length=1000)
]


class CreateProjectRequest(BaseModel):
    name: ProjectName
    description: ProjectDescription = None

    @field_validator("description")
    @classmethod
    def empty_description_is_none(cls, value: str | None) -> str | None:
        return value or None


class UpdateProjectRequest(BaseModel):
    """Send only the fields to change. A null or empty description clears it."""

    name: ProjectName | None = None
    description: ProjectDescription = None

    @field_validator("name")
    @classmethod
    def name_cannot_be_null(cls, value: str | None) -> str | None:
        if value is None:
            raise ValueError("name cannot be null")
        return value

    @field_validator("description")
    @classmethod
    def empty_description_is_none(cls, value: str | None) -> str | None:
        return value or None


@router.get(
    "",
    responses={
        **UNAUTHENTICATED,
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "description": "invalid_role, invalid_cursor or a malformed parameter"
        },
    },
)
def list_projects(
    user_id: CurrentUser,
    session: DbSession,
    q: Annotated[str | None, Query(max_length=200)] = None,
    role: Annotated[str | None, Query(max_length=100)] = None,
    sort: Literal["created_at", "name", "updated_at"] = "created_at",
    order: Literal["asc", "desc"] | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: str | None = None,
) -> ProjectList:
    """Projects of the caller. ``q`` matches part of the name, ignoring case.

    ``role`` is a comma-separated list. ``order`` defaults to A to Z for names
    and newest first otherwise. A cursor only works with the query that made it.
    """
    try:
        page = service.list_projects(
            session,
            user_id,
            q=q.strip() if q else None,
            roles=service.parse_roles(role),
            sort=sort,
            order=order,
            limit=limit,
            cursor=cursor,
        )
    except service.InvalidRoleError:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={
                "code": "invalid_role",
                "message": "Role must be owner, admin, reviewer or viewer.",
            },
        ) from None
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


FORBIDDEN_RESPONSES: dict[int | str, dict[str, Any]] = {
    **UNAUTHENTICATED,
    status.HTTP_403_FORBIDDEN: {"description": "Caller's role does not allow this"},
    status.HTTP_404_NOT_FOUND: {"description": "Missing, deleted, or not a member"},
}


@router.patch("/{project_id}", responses=FORBIDDEN_RESPONSES)
def update_project(
    project_id: str, body: UpdateProjectRequest, user_id: CurrentUser, session: DbSession
) -> ProjectView:
    """Rename a project or change its description. Owners and admins only."""
    try:
        parsed = uuid.UUID(project_id)
    except ValueError:
        raise NOT_FOUND from None
    fields = body.model_fields_set
    try:
        row = service.update_project(
            session,
            user_id,
            parsed,
            name=body.name if "name" in fields else service.UNSET,
            description=body.description if "description" in fields else service.UNSET,
        )
    except service.ProjectNotFoundError:
        raise NOT_FOUND from None
    except service.ProjectForbiddenError:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only owners and admins can edit a project."},
        ) from None
    return ProjectView(**vars(row))


@router.delete(
    "/{project_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses={
        **UNAUTHENTICATED,
        status.HTTP_403_FORBIDDEN: {"description": "Caller is a member but not the owner"},
        status.HTTP_404_NOT_FOUND: {"description": "Missing, already deleted, or not a member"},
    },
)
def delete_project(project_id: str, user_id: CurrentUser, session: DbSession) -> Response:
    """Delete a project. Only its owner can. The project's records are kept."""
    try:
        parsed = uuid.UUID(project_id)
    except ValueError:
        raise NOT_FOUND from None
    result = service.delete_project(session, user_id, parsed)
    if result is service.DeleteResult.NOT_FOUND:
        raise NOT_FOUND
    if result is service.DeleteResult.FORBIDDEN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only the project owner can delete it."},
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
