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
    [
        ("get", "/api/projects"),
        ("post", "/api/projects"),
        ("get", f"/api/projects/{uuid.uuid4()}"),
        ("delete", f"/api/projects/{uuid.uuid4()}"),
        ("patch", f"/api/projects/{uuid.uuid4()}"),
    ],
)
def test_unauthenticated_requests_get_401(
    sessions: sessionmaker[Session], method: str, path: str
) -> None:
    client = make_client(sessions, None)
    body = {"name": "x"} if method in ("post", "patch") else None
    response = client.request(method, path, json=body)
    assert response.status_code == 401


# --- Delete -----------------------------------------------------------------


def test_owner_deletes_project(client_a: TestClient, sessions: sessionmaker[Session]) -> None:
    created = client_a.post("/api/projects", json={"name": "Doomed"}).json()

    response = client_a.delete(f"/api/projects/{created['id']}")

    assert response.status_code == 204
    assert response.content == b""
    assert client_a.get("/api/projects").json()["items"] == []
    assert client_a.get(f"/api/projects/{created['id']}").json() == NOT_FOUND
    with sessions() as session:
        workspace = session.get(Workspace, uuid.UUID(created["id"]))
        assert workspace is not None  # soft delete: the row is kept
        assert workspace.deleted_at is not None
        actions = session.scalars(
            select(AuditEvent.action)
            .where(AuditEvent.workspace_id == workspace.id)
            .order_by(AuditEvent.occurred_at)
        ).all()
        assert actions == ["workspace.created", "workspace.deleted"]


def test_deleting_twice_is_404(client_a: TestClient) -> None:
    created = client_a.post("/api/projects", json={"name": "Once"}).json()
    assert client_a.delete(f"/api/projects/{created['id']}").status_code == 204
    second = client_a.delete(f"/api/projects/{created['id']}")
    assert second.status_code == 404
    assert second.json() == NOT_FOUND


def test_non_member_cannot_delete_and_learns_nothing(
    client_a: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    response = client_a.delete(f"/api/projects/{world.ws_b}")
    assert response.status_code == 404
    assert response.json() == NOT_FOUND
    with sessions() as session:
        workspace = session.get(Workspace, world.ws_b)
        assert workspace is not None and workspace.deleted_at is None


@pytest.mark.parametrize("role", ["admin", "reviewer", "viewer"])
def test_only_owner_can_delete(
    client_a: TestClient, world: World, sessions: sessionmaker[Session], role: str
) -> None:
    with sessions() as session, session.begin():
        session.add(WorkspaceMembership(workspace_id=world.ws_b, user_id=world.a, role=role))

    response = client_a.delete(f"/api/projects/{world.ws_b}")

    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "forbidden"
    with sessions() as session:
        workspace = session.get(Workspace, world.ws_b)
        assert workspace is not None and workspace.deleted_at is None


@pytest.mark.parametrize("project_id", [str(uuid.uuid4()), "not-a-uuid"])
def test_delete_missing_or_malformed_is_404(client_a: TestClient, project_id: str) -> None:
    response = client_a.delete(f"/api/projects/{project_id}")
    assert response.status_code == 404
    assert response.json() == NOT_FOUND


def test_deleted_project_hidden_from_other_members(
    client_b: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    with sessions() as session, session.begin():
        session.add(WorkspaceMembership(workspace_id=world.ws_b, user_id=world.a, role="viewer"))
    client_a = make_client(sessions, world.a)
    assert [p["name"] for p in client_a.get("/api/projects").json()["items"]] == ["B's"]

    assert client_b.delete(f"/api/projects/{world.ws_b}").status_code == 204

    assert client_a.get("/api/projects").json()["items"] == []
    assert client_a.get(f"/api/projects/{world.ws_b}").status_code == 404


def test_failed_audit_insert_leaves_project_undeleted(
    client_a: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = client_a.post("/api/projects", json={"name": "Sturdy"}).json()

    def fail(*_: object, **__: object) -> None:
        raise RuntimeError("boom")

    event.listen(AuditEvent, "before_insert", fail)
    try:
        with sessions() as session, pytest.raises(RuntimeError):
            service.delete_project(session, world.a, uuid.UUID(created["id"]))
    finally:
        event.remove(AuditEvent, "before_insert", fail)
    with sessions() as session:
        workspace = session.get(Workspace, uuid.UUID(created["id"]))
        assert workspace is not None and workspace.deleted_at is None


# --- Edit -------------------------------------------------------------------


def audit_details(sessions: sessionmaker[Session], workspace_id: uuid.UUID) -> list[object]:
    with sessions() as session:
        return list(
            session.scalars(
                select(AuditEvent.details)
                .where(
                    AuditEvent.workspace_id == workspace_id,
                    AuditEvent.action == "workspace.updated",
                )
                .order_by(AuditEvent.occurred_at)
            ).all()
        )


def test_owner_edits_name_and_description(
    client_a: TestClient, sessions: sessionmaker[Session]
) -> None:
    created = client_a.post("/api/projects", json={"name": "Old", "description": "Before"}).json()

    response = client_a.patch(
        f"/api/projects/{created['id']}", json={"name": "  New  ", "description": " After "}
    )

    assert response.status_code == 200
    body = response.json()
    assert (body["name"], body["description"], body["role"]) == ("New", "After", "owner")
    assert body["updated_at"] >= created["updated_at"]
    assert client_a.get(f"/api/projects/{created['id']}").json()["name"] == "New"
    assert audit_details(sessions, uuid.UUID(created["id"])) == [
        {"changed": ["name", "description"]}
    ]


def test_partial_edit_leaves_other_field_alone(client_a: TestClient) -> None:
    created = client_a.post("/api/projects", json={"name": "Keep", "description": "Me"}).json()

    renamed = client_a.patch(f"/api/projects/{created['id']}", json={"name": "Renamed"}).json()
    assert (renamed["name"], renamed["description"]) == ("Renamed", "Me")

    redescribed = client_a.patch(
        f"/api/projects/{created['id']}", json={"description": "New text"}
    ).json()
    assert (redescribed["name"], redescribed["description"]) == ("Renamed", "New text")


@pytest.mark.parametrize("description", ["", "   ", None])
def test_edit_can_clear_description(client_a: TestClient, description: str | None) -> None:
    created = client_a.post("/api/projects", json={"name": "P", "description": "Text"}).json()
    response = client_a.patch(f"/api/projects/{created['id']}", json={"description": description})
    assert response.json()["description"] is None


def test_unchanged_edit_writes_no_audit_event(
    client_a: TestClient, sessions: sessionmaker[Session]
) -> None:
    created = client_a.post("/api/projects", json={"name": "Same", "description": "Same"}).json()
    response = client_a.patch(
        f"/api/projects/{created['id']}", json={"name": "Same", "description": "Same"}
    )
    assert response.status_code == 200
    assert client_a.patch(f"/api/projects/{created['id']}", json={}).status_code == 200
    assert audit_details(sessions, uuid.UUID(created["id"])) == []


@pytest.mark.parametrize(
    "payload",
    [
        {"name": ""},
        {"name": "   "},
        {"name": None},
        {"name": "x" * 201},
        {"description": "x" * 1001},
    ],
)
def test_edit_validation(client_a: TestClient, payload: dict[str, object]) -> None:
    created = client_a.post("/api/projects", json={"name": "Valid"}).json()
    response = client_a.patch(f"/api/projects/{created['id']}", json=payload)
    assert response.status_code == 422
    assert client_a.get(f"/api/projects/{created['id']}").json()["name"] == "Valid"


def test_admin_can_edit(
    client_a: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    with sessions() as session, session.begin():
        session.add(WorkspaceMembership(workspace_id=world.ws_b, user_id=world.a, role="admin"))
    response = client_a.patch(f"/api/projects/{world.ws_b}", json={"name": "Admin edit"})
    assert response.status_code == 200
    assert (response.json()["name"], response.json()["role"]) == ("Admin edit", "admin")


@pytest.mark.parametrize("role", ["reviewer", "viewer"])
def test_reviewers_and_viewers_cannot_edit(
    client_a: TestClient, world: World, sessions: sessionmaker[Session], role: str
) -> None:
    with sessions() as session, session.begin():
        session.add(WorkspaceMembership(workspace_id=world.ws_b, user_id=world.a, role=role))
    response = client_a.patch(f"/api/projects/{world.ws_b}", json={"name": "Nope"})
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "forbidden"
    with sessions() as session:
        workspace = session.get(Workspace, world.ws_b)
        assert workspace is not None and workspace.name == "B's"


def test_non_member_edit_is_404(client_a: TestClient, world: World) -> None:
    response = client_a.patch(f"/api/projects/{world.ws_b}", json={"name": "Nope"})
    assert response.status_code == 404
    assert response.json() == NOT_FOUND


@pytest.mark.parametrize("project_id", [str(uuid.uuid4()), "not-a-uuid"])
def test_edit_missing_or_malformed_is_404(client_a: TestClient, project_id: str) -> None:
    response = client_a.patch(f"/api/projects/{project_id}", json={"name": "Nope"})
    assert response.status_code == 404
    assert response.json() == NOT_FOUND


def test_deleted_project_cannot_be_edited(client_a: TestClient) -> None:
    created = client_a.post("/api/projects", json={"name": "Gone"}).json()
    client_a.delete(f"/api/projects/{created['id']}")
    response = client_a.patch(f"/api/projects/{created['id']}", json={"name": "Back"})
    assert response.status_code == 404


def test_failed_audit_insert_leaves_project_unchanged(
    client_a: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = client_a.post("/api/projects", json={"name": "Original"}).json()

    def fail(*_: object, **__: object) -> None:
        raise RuntimeError("boom")

    event.listen(AuditEvent, "before_insert", fail)
    try:
        with sessions() as session, pytest.raises(RuntimeError):
            service.update_project(session, world.a, uuid.UUID(created["id"]), name="Changed")
    finally:
        event.remove(AuditEvent, "before_insert", fail)
    with sessions() as session:
        workspace = session.get(Workspace, uuid.UUID(created["id"]))
        assert workspace is not None and workspace.name == "Original"
