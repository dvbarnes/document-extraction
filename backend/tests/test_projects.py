"""Projects API: membership-scoped listing, creation and 404 behaviour (real PostgreSQL)."""

import uuid
from collections.abc import Iterator
from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, event, func, select, text
from sqlalchemy.orm import Session, sessionmaker

from app.auth import get_current_user_id
from app.db import get_session
from app.main import create_app
from app.models import AuditEvent, User, Workspace, WorkspaceMembership
from app.projects import service

pytestmark = pytest.mark.db


@dataclass
class World:
    a: uuid.UUID
    b: uuid.UUID
    ws_b: uuid.UUID


@pytest.fixture
def sessions(migrated_engine: Engine) -> Iterator[sessionmaker[Session]]:
    yield sessionmaker(bind=migrated_engine, expire_on_commit=False)
    with migrated_engine.begin() as connection:
        connection.execute(text("TRUNCATE audit_events, workspaces, users CASCADE"))


@pytest.fixture
def world(sessions: sessionmaker[Session]) -> World:
    with sessions() as session, session.begin():
        a = User(email="a@example.com", display_name="A")
        b = User(email="b@example.com", display_name="B")
        ws_b = Workspace(name="B's", slug="bs")
        session.add_all([a, b, ws_b])
        session.flush()
        session.add(WorkspaceMembership(workspace_id=ws_b.id, user_id=b.id, role="owner"))
        return World(a.id, b.id, ws_b.id)


def make_client(sessions: sessionmaker[Session], user_id: uuid.UUID | None) -> TestClient:
    app = create_app()

    def _session() -> Iterator[Session]:
        with sessions() as session:
            yield session

    app.dependency_overrides[get_session] = _session
    if user_id is not None:
        app.dependency_overrides[get_current_user_id] = lambda: user_id
    return TestClient(app)


@pytest.fixture
def client_a(sessions: sessionmaker[Session], world: World) -> TestClient:
    return make_client(sessions, world.a)


@pytest.fixture
def client_b(sessions: sessionmaker[Session], world: World) -> TestClient:
    return make_client(sessions, world.b)


NOT_FOUND = {"detail": {"code": "not_found", "message": "Project not found."}}


def test_listing_and_detail_are_isolated(client_a: TestClient, client_b: TestClient) -> None:
    assert client_a.get("/api/projects").json() == {"items": [], "next_cursor": None}
    created = client_a.post("/api/projects", json={"name": "Mine"}).json()
    assert [p["id"] for p in client_a.get("/api/projects").json()["items"]] == [created["id"]]
    b_items = client_b.get("/api/projects").json()["items"]
    assert [p["name"] for p in b_items] == ["B's"]
    assert client_b.get(f"/api/projects/{created['id']}").json() == NOT_FOUND
    assert client_b.get(f"/api/projects/{created['id']}").status_code == 404


def test_detail_returns_role_and_hides_slug(client_b: TestClient, world: World) -> None:
    body = client_b.get(f"/api/projects/{world.ws_b}").json()
    assert body["role"] == "owner"
    assert set(body) == {"id", "name", "description", "role", "created_at", "updated_at"}


@pytest.mark.parametrize("project_id", [str(uuid.uuid4()), "not-a-uuid", "123"])
def test_missing_and_malformed_ids_are_404(client_a: TestClient, project_id: str) -> None:
    response = client_a.get(f"/api/projects/{project_id}")
    assert response.status_code == 404
    assert response.json() == NOT_FOUND


def test_other_users_project_looks_missing(client_a: TestClient, world: World) -> None:
    response = client_a.get(f"/api/projects/{world.ws_b}")
    assert response.status_code == 404
    assert response.json() == NOT_FOUND


def test_pagination_has_no_gaps_or_duplicates(client_a: TestClient) -> None:
    created = [
        client_a.post("/api/projects", json={"name": f"P{i}"}).json()["id"] for i in range(7)
    ]
    seen: list[str] = []
    cursor: str | None = None
    pages = 0
    while True:
        params: dict[str, str | int] = {"limit": 3}
        if cursor:
            params["cursor"] = cursor
        body = client_a.get("/api/projects", params=params).json()
        seen += [p["id"] for p in body["items"]]
        pages += 1
        cursor = body["next_cursor"]
        if cursor is None:
            break
    assert pages == 3
    assert seen == created[::-1]


def test_invalid_cursor_is_422(client_a: TestClient) -> None:
    response = client_a.get("/api/projects", params={"cursor": "!!nope"})
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "invalid_cursor"


@pytest.mark.parametrize("limit", [0, 101])
def test_limit_bounds(client_a: TestClient, limit: int) -> None:
    assert client_a.get("/api/projects", params={"limit": limit}).status_code == 422


def test_create_trims_and_writes_owner_and_audit(
    client_a: TestClient, sessions: sessionmaker[Session], world: World
) -> None:
    response = client_a.post(
        "/api/projects", json={"name": "  Quarterly Report!  ", "description": "  hi  "}
    )
    assert response.status_code == 201
    body = response.json()
    assert (body["name"], body["description"], body["role"]) == ("Quarterly Report!", "hi", "owner")
    with sessions() as session:
        workspace = session.get(Workspace, uuid.UUID(body["id"]))
        assert workspace is not None
        assert workspace.slug == "quarterly-report"
        membership = session.scalars(
            select(WorkspaceMembership).where(WorkspaceMembership.workspace_id == workspace.id)
        ).one()
        assert (membership.user_id, membership.role) == (world.a, "owner")
        audit = session.scalars(
            select(AuditEvent).where(AuditEvent.target_id == workspace.id)
        ).one()
        assert (audit.action, audit.target_type, audit.actor_user_id) == (
            "workspace.created",
            "workspace",
            world.a,
        )
        assert audit.workspace_id == workspace.id


@pytest.mark.parametrize("description", ["", "   ", None])
def test_empty_description_becomes_null(client_a: TestClient, description: str | None) -> None:
    body = client_a.post("/api/projects", json={"name": "X", "description": description}).json()
    assert body["description"] is None


@pytest.mark.parametrize(
    "payload",
    [
        {"name": ""},
        {"name": "   "},
        {"name": "x" * 201},
        {"name": "ok", "description": "d" * 1001},
        {},
    ],
)
def test_create_validation(client_a: TestClient, payload: dict[str, str]) -> None:
    response = client_a.post("/api/projects", json=payload)
    assert response.status_code == 422
    assert isinstance(response.json()["detail"], list)


def test_length_limits_accepted(client_a: TestClient) -> None:
    response = client_a.post("/api/projects", json={"name": "n" * 200, "description": "d" * 1000})
    assert response.status_code == 201


def test_duplicate_names_and_slug_collisions_are_handled(
    client_a: TestClient, sessions: sessionmaker[Session]
) -> None:
    ids = [client_a.post("/api/projects", json={"name": "Same"}).json()["id"] for _ in range(3)]
    assert len(set(ids)) == 3
    with sessions() as session:
        slugs = list(session.scalars(select(Workspace.slug).where(Workspace.name == "Same")))
    assert len(set(slugs)) == 3
    assert "same" in slugs
    assert all(s.startswith("same") for s in slugs)


def test_odd_names_get_valid_slugs() -> None:
    assert service.make_slug("日本語") == "project"
    assert service.make_slug("--A  b--") == "a-b"
    assert len(service.make_slug("x" * 300)) == 100


def test_failed_membership_insert_leaves_no_workspace(
    sessions: sessionmaker[Session], world: World, migrated_engine: Engine
) -> None:
    def fail(*_: object, **__: object) -> None:
        raise RuntimeError("boom")

    event.listen(WorkspaceMembership, "before_insert", fail)
    try:
        with sessions() as session, pytest.raises(RuntimeError):
            service.create_project(session, world.a, name="Doomed", description=None)
    finally:
        event.remove(WorkspaceMembership, "before_insert", fail)
    with sessions() as session:
        count = session.scalar(
            select(func.count()).select_from(Workspace).where(Workspace.name == "Doomed")
        )
        assert count == 0


@pytest.mark.parametrize(
    ("method", "path"),
    [("get", "/api/projects"), ("post", "/api/projects"), ("get", f"/api/projects/{uuid.uuid4()}")],
)
def test_unauthenticated_requests_get_401(
    sessions: sessionmaker[Session], method: str, path: str
) -> None:
    client = make_client(sessions, None)
    response = client.request(method, path, json={"name": "x"} if method == "post" else None)
    assert response.status_code == 401
