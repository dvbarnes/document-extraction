"""FastAPI application entry point."""

from typing import Annotated

from fastapi import APIRouter, Depends, FastAPI, Response, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from sqlalchemy import Engine

from app.config import get_settings
from app.db import check_database, get_engine
from app.documents.api import router as documents_router
from app.extraction_schemas.api import router as schemas_router
from app.jobs.api import router as runs_router
from app.projects.api import router as projects_router
from app.reviews.api import router as reviews_router
from app.uploads.api import router as uploads_router


class LivenessResponse(BaseModel):
    status: str


class ReadinessResponse(BaseModel):
    status: str
    checks: dict[str, str]


health = APIRouter(prefix="/health", tags=["health"])


@health.get("/live")
def live() -> LivenessResponse:
    """The process is up. Does not touch dependencies."""
    return LivenessResponse(status="ok")


@health.get(
    "/ready",
    responses={status.HTTP_503_SERVICE_UNAVAILABLE: {"model": ReadinessResponse}},
)
def ready(response: Response, engine: Annotated[Engine, Depends(get_engine)]) -> ReadinessResponse:
    """The API can serve traffic. Reports each dependency as ok or unavailable.

    Error details are deliberately omitted: they can contain hostnames,
    usernames or connection strings.
    """
    database_ok = check_database(engine)
    if not database_ok:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return ReadinessResponse(
        status="ok" if database_ok else "unavailable",
        checks={"database": "ok" if database_ok else "unavailable"},
    )


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(title="Document Extraction API", version="0.1.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_allowed_origins,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.include_router(health, prefix="/api")
    app.include_router(runs_router, prefix="/api")
    app.include_router(projects_router, prefix="/api")
    app.include_router(uploads_router, prefix="/api")
    app.include_router(documents_router, prefix="/api")
    app.include_router(schemas_router, prefix="/api")
    app.include_router(reviews_router, prefix="/api")
    return app
