"""The document queue listing and retry endpoints against real PostgreSQL."""

import hashlib
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, func, select, text, update
from sqlalchemy.orm import Session, sessionmaker

from app.db import get_session
from app.jobs.api import get_sender
from app.main import create_app
from app.models import (
    AuditEvent,
    Document,
    DocumentVersion,
    ExtractionRun,
    ExtractionSchema,
    ExtractionSchemaVersion,
    ReviewRevision,
    RunStage,
    User,
    Workspace,
    WorkspaceMembership,
)

pytestmark = pytest.mark.db


@dataclass
class World:
    workspace_id: uuid.UUID
    other_workspace_id: uuid.UUID
    reviewer: uuid.UUID
    viewer: uuid.UUID
    outsider: uuid.UUID
    schema_version_id: uuid.UUID
    other_schema_version_id: uuid.UUID


class Queue:
    def __init__(self) -> None:
        self.sent: list[uuid.UUID] = []

    def __call__(self, run_id: uuid.UUID, countdown: int = 0) -> None:
        self.sent.append(run_id)


@pytest.fixture
def sessions(migrated_engine: Engine) -> Iterator[sessionmaker[Session]]:
    yield sessionmaker(bind=migrated_engine, expire_on_commit=False)
    with migrated_engine.begin() as connection:
        connection.execute(text("TRUNCATE workspaces, users CASCADE"))


@pytest.fixture
def world(sessions: sessionmaker[Session]) -> World:
    with sessions() as session, session.begin():
        ws = Workspace(name="A", slug="a")
        other = Workspace(name="B", slug="b")
        users = [User(email=f"{n}@example.com", display_name=n) for n in ("rev", "view", "out")]
        session.add_all([ws, other, *users])
        session.flush()
        session.add_all(
            [
                WorkspaceMembership(workspace_id=ws.id, user_id=users[0].id, role="reviewer"),
                WorkspaceMembership(workspace_id=ws.id, user_id=users[1].id, role="viewer"),
                WorkspaceMembership(workspace_id=other.id, user_id=users[2].id, role="owner"),
            ]
        )
        versions = []
        for workspace in (ws, other):
            schema = ExtractionSchema(workspace_id=workspace.id, name="S")
            session.add(schema)
            session.flush()
            version = ExtractionSchemaVersion(
                workspace_id=workspace.id, schema_id=schema.id, version_number=1, definition={}
            )
            session.add(version)
            session.flush()
            versions.append(version.id)
        return World(ws.id, other.id, users[0].id, users[1].id, users[2].id, *versions)


@pytest.fixture
def queue() -> Queue:
    return Queue()


@pytest.fixture
def client(sessions: sessionmaker[Session], queue: Queue) -> Iterator[TestClient]:
    app = create_app()

    def session_dep() -> Iterator[Session]:
        with sessions() as session:
            yield session

    app.dependency_overrides[get_session] = session_dep
    app.dependency_overrides[get_sender] = lambda: queue
    yield TestClient(app)


def add_run(
    sessions: sessionmaker[Session],
    workspace_id: uuid.UUID,
    schema_version_id: uuid.UUID,
    *,
    status: str = "queued",
    created_at: datetime | None = None,
    title: str = "Invoice",
    version_status: str = "ready",
    run_id: uuid.UUID | None = None,
) -> uuid.UUID:
    with sessions() as session, session.begin():
        document = Document(workspace_id=workspace_id, title=title)
        session.add(document)
        session.flush()
        version = DocumentVersion(
            workspace_id=workspace_id,
            document_id=document.id,
            version_number=1,
            object_key=f"k/{uuid.uuid4()}.pdf",
            original_filename=f"{title}.pdf",
            content_type="application/pdf",
            size_bytes=1,
            sha256=hashlib.sha256(b"x").hexdigest(),
            status=version_status,
        )
        session.add(version)
        session.flush()
        run = ExtractionRun(
            workspace_id=workspace_id,
            document_version_id=version.id,
            schema_version_id=schema_version_id,
            status=status,
            error_code="parse_failed" if status == "failed" else None,
            error_message="The PDF could not be read." if status == "failed" else None,
            current_stage="parsing" if status == "failed" else None,
        )
        if run_id:
            run.id = run_id
        if created_at:
            run.created_at = created_at
        session.add(run)
        session.flush()
        for position, name in enumerate(("parsing", "extraction", "validation"), start=1):
            done = status == "ready_for_review" or (status == "failed" and position == 1)
            session.add(
                RunStage(
                    workspace_id=workspace_id,
                    run_id=run.id,
                    name=name,
                    position=position,
                    status=("completed" if done and status == "ready_for_review" else "pending"),
                )
            )
        return run.id


def listing(
    client: TestClient, world: World, user: uuid.UUID | None = None, **params: Any
) -> dict[str, Any]:
    response = client.get(
        "/api/document-queue",
        params={
            "workspace_id": str(world.workspace_id),
            "user_id": str(user or world.reviewer),
            **params,
        },
    )
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def test_listing_shows_state_progress_failures_and_review_readiness(
    client: TestClient, sessions: sessionmaker[Session], world: World
) -> None:
    add_run(sessions, world.workspace_id, world.schema_version_id, status="ready_for_review")
    add_run(sessions, world.workspace_id, world.schema_version_id, status="failed")
    body = listing(client, world)
    by_status = {item["status"]: item for item in body["items"]}
    ready = by_status["ready_for_review"]
    assert ready["review_ready"] is True
    assert ready["progress"] == {"completed_stages": 3, "total_stages": 3, "percent": 100}
    assert ready["can_retry"] is False
    failed = by_status["failed"]
    assert failed["review_ready"] is False
    assert failed["can_retry"] is True
    assert failed["error"] == {"code": "parse_failed", "message": "The PDF could not be read."}
    assert failed["current_stage"] == "parsing"
    assert failed["document_title"] == "Invoice"
    assert body["next_cursor"] is None


def test_filters_by_one_or_several_states(
    client: TestClient, sessions: sessionmaker[Session], world: World
) -> None:
    for status in ("queued", "processing", "failed", "failed"):
        add_run(sessions, world.workspace_id, world.schema_version_id, status=status)
    failed = listing(client, world, status="failed")["items"]
    assert [i["status"] for i in failed] == ["failed", "failed"]
    active = listing(client, world, status=["queued", "processing"])["items"]
    assert sorted(i["status"] for i in active) == ["processing", "queued"]
    response = client.get(
        "/api/document-queue",
        params={
            "workspace_id": str(world.workspace_id),
            "user_id": str(world.reviewer),
            "status": "bogus",
        },
    )
    assert response.status_code == 422


def test_pagination_has_no_duplicates_or_gaps_with_identical_timestamps_and_changes(
    client: TestClient, sessions: sessionmaker[Session], world: World
) -> None:
    same = datetime(2026, 1, 1, tzinfo=UTC)
    expected: set[uuid.UUID] = set()
    for i in range(7):
        # Five runs share one timestamp, so only the id can order them.
        stamp = same if i < 5 else same + timedelta(minutes=i)
        expected.add(
            add_run(
                sessions,
                world.workspace_id,
                world.schema_version_id,
                created_at=stamp,
                title=f"d{i}",
            )
        )
    seen: list[uuid.UUID] = []
    cursor: str | None = None
    while True:
        params: dict[str, Any] = {"limit": 2}
        if cursor:
            params["cursor"] = cursor
        page = listing(client, world, **params)
        seen += [uuid.UUID(i["run_id"]) for i in page["items"]]
        if len(seen) == 2:
            # Status changes and a brand new run between pages must not disturb paging.
            with sessions() as session, session.begin():
                session.execute(update(ExtractionRun).values(status="processing"))
            add_run(sessions, world.workspace_id, world.schema_version_id, title="late")
        cursor = page["next_cursor"]
        if cursor is None:
            break
    assert len(seen) == len(set(seen)) == 7
    assert set(seen) == expected


def test_invalid_cursor_and_limit_are_rejected(client: TestClient, world: World) -> None:
    params = {"workspace_id": str(world.workspace_id), "user_id": str(world.reviewer)}
    for cursor in ("not-a-cursor", "////", "MjAyNnx4"):
        response = client.get("/api/document-queue", params={**params, "cursor": cursor})
        assert response.status_code == 422
    assert client.get("/api/document-queue", params={**params, "limit": 0}).status_code == 422
    assert client.get("/api/document-queue", params={**params, "limit": 101}).status_code == 422


def test_other_workspaces_never_appear_and_non_members_are_refused(
    client: TestClient, sessions: sessionmaker[Session], world: World
) -> None:
    mine = add_run(sessions, world.workspace_id, world.schema_version_id)
    add_run(sessions, world.other_workspace_id, world.other_schema_version_id, title="secret")
    items = listing(client, world)["items"]
    assert [i["run_id"] for i in items] == [str(mine)]
    # A member of another workspace is refused outright, not shown an empty list.
    response = client.get(
        "/api/document-queue",
        params={"workspace_id": str(world.workspace_id), "user_id": str(world.outsider)},
    )
    assert response.status_code == 403
    assert "secret" not in response.text


def test_retry_creates_one_linked_run_and_leaves_the_failed_run_untouched(
    client: TestClient,
    sessions: sessionmaker[Session],
    world: World,
    queue: Queue,
) -> None:
    failed_id = add_run(sessions, world.workspace_id, world.schema_version_id, status="failed")
    with sessions() as session, session.begin():
        # An approved review on the failed run must survive the retry untouched.
        session.add(
            ReviewRevision(
                workspace_id=world.workspace_id,
                run_id=failed_id,
                revision_number=1,
                status="approved",
                values={"total": 1},
                reviewer_id=world.reviewer,
            )
        )
    body = {"workspace_id": str(world.workspace_id), "user_id": str(world.reviewer)}
    first = client.post(f"/api/extraction-runs/{failed_id}/retry", json=body)
    assert first.status_code == 202
    second = client.post(f"/api/extraction-runs/{failed_id}/retry", json=body)
    assert second.status_code == 200
    assert second.json()["id"] == first.json()["id"]
    assert queue.sent == [uuid.UUID(first.json()["id"])]
    with sessions() as session:
        runs = session.scalars(select(ExtractionRun)).all()
        assert len(runs) == 2
        old = next(r for r in runs if r.id == failed_id)
        new = next(r for r in runs if r.id != failed_id)
        assert (old.status, old.error_code) == ("failed", "parse_failed")
        assert new.retry_of_run_id == failed_id
        assert new.document_version_id == old.document_version_id
        assert new.requested_by_id == world.reviewer
        assert session.scalar(select(func.count()).select_from(RunStage)) == 6
        revision = session.scalars(select(ReviewRevision)).one()
        assert (revision.run_id, revision.status) == (failed_id, "approved")
        assert session.scalars(select(AuditEvent.action)).all() == ["run.retry"]
    items = {i["run_id"]: i for i in listing(client, world)["items"]}
    assert items[str(failed_id)]["can_retry"] is False
    assert items[str(failed_id)]["retried_by_run_id"] == first.json()["id"]
    assert items[first.json()["id"]]["retry_of_run_id"] == str(failed_id)


def test_concurrent_retries_start_exactly_one_run(
    client: TestClient, sessions: sessionmaker[Session], world: World, queue: Queue
) -> None:
    failed_id = add_run(sessions, world.workspace_id, world.schema_version_id, status="failed")
    body = {"workspace_id": str(world.workspace_id), "user_id": str(world.reviewer)}

    def attempt(_: int) -> tuple[int, str]:
        response = client.post(f"/api/extraction-runs/{failed_id}/retry", json=body)
        return response.status_code, response.json()["id"]

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(attempt, range(8)))
    assert {status for status, _ in results} <= {200, 202}
    assert [status for status, _ in results].count(202) == 1
    assert len({run_id for _, run_id in results}) == 1
    with sessions() as session:
        assert session.scalar(select(func.count()).select_from(ExtractionRun)) == 2
    assert len(queue.sent) == 1


def test_retry_is_authorized_and_workspace_scoped(
    client: TestClient, sessions: sessionmaker[Session], world: World
) -> None:
    failed_id = add_run(sessions, world.workspace_id, world.schema_version_id, status="failed")
    url = f"/api/extraction-runs/{failed_id}/retry"
    ws = str(world.workspace_id)
    assert (
        client.post(url, json={"workspace_id": ws, "user_id": str(world.viewer)}).status_code == 403
    )
    assert (
        client.post(url, json={"workspace_id": ws, "user_id": str(world.outsider)}).status_code
        == 403
    )
    # Naming the other workspace hides the run: not found, never retried.
    other = {"workspace_id": str(world.other_workspace_id), "user_id": str(world.outsider)}
    assert client.post(url, json=other).status_code == 404
    with sessions() as session:
        assert session.scalar(select(func.count()).select_from(ExtractionRun)) == 1


@pytest.mark.parametrize("status", ["queued", "processing", "ready_for_review", "canceled"])
def test_only_failed_runs_can_be_retried(
    client: TestClient, sessions: sessionmaker[Session], world: World, status: str
) -> None:
    run_id = add_run(sessions, world.workspace_id, world.schema_version_id, status=status)
    response = client.post(
        f"/api/extraction-runs/{run_id}/retry",
        json={"workspace_id": str(world.workspace_id), "user_id": str(world.reviewer)},
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "not_retryable"


def test_retry_refuses_a_version_that_is_no_longer_ready(
    client: TestClient, sessions: sessionmaker[Session], world: World
) -> None:
    run_id = add_run(
        sessions,
        world.workspace_id,
        world.schema_version_id,
        status="failed",
        version_status="expired",
    )
    response = client.post(
        f"/api/extraction-runs/{run_id}/retry",
        json={"workspace_id": str(world.workspace_id), "user_id": str(world.reviewer)},
    )
    assert response.status_code == 409
