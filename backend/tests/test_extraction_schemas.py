"""Extraction schema API: validation, versioning, immutability, access (real PostgreSQL)."""

import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, func, select, text
from sqlalchemy.orm import Session, sessionmaker

from app.auth import get_current_user_id
from app.db import get_session
from app.main import create_app
from app.models import (
    AuditEvent,
    ExtractionSchema,
    ExtractionSchemaVersion,
    User,
    Workspace,
    WorkspaceMembership,
)

pytestmark = pytest.mark.db


@dataclass
class World:
    project: uuid.UUID
    users: dict[str, uuid.UUID]


@pytest.fixture
def sessions(migrated_engine: Engine) -> Iterator[sessionmaker[Session]]:
    yield sessionmaker(bind=migrated_engine, expire_on_commit=False)
    with migrated_engine.begin() as connection:
        connection.execute(text("TRUNCATE audit_events, workspaces, users CASCADE"))


@pytest.fixture
def world(sessions: sessionmaker[Session]) -> World:
    with sessions() as session, session.begin():
        workspace = Workspace(name="P", slug="p")
        session.add(workspace)
        users = {
            role: User(email=f"{role}@example.com", display_name=role)
            for role in ("owner", "admin", "reviewer", "viewer", "outsider")
        }
        session.add_all(users.values())
        session.flush()
        for role in ("owner", "admin", "reviewer", "viewer"):
            session.add(
                WorkspaceMembership(workspace_id=workspace.id, user_id=users[role].id, role=role)
            )
        return World(workspace.id, {role: user.id for role, user in users.items()})


def client_for(sessions: sessionmaker[Session], user_id: uuid.UUID | None) -> TestClient:
    app = create_app()

    def _session() -> Iterator[Session]:
        with sessions() as session:
            yield session

    app.dependency_overrides[get_session] = _session
    if user_id is not None:
        app.dependency_overrides[get_current_user_id] = lambda: user_id
    return TestClient(app)


@pytest.fixture
def owner(sessions: sessionmaker[Session], world: World) -> TestClient:
    return client_for(sessions, world.users["owner"])


def field(key: str = "invoice_number", **overrides: Any) -> dict[str, Any]:
    return {
        "key": key,
        "display_name": key.replace("_", " ").title(),
        "instructions": "",
        "type": "string",
        "required": False,
        "allowed_values": [],
        **overrides,
    }


def url(world: World, suffix: str = "") -> str:
    return f"/api/projects/{world.project}/schemas{suffix}"


def create(
    client: TestClient, world: World, fields: list[dict[str, Any]], name: str = "Invoice"
) -> Any:
    return client.post(url(world), json={"name": name, "fields": fields})


def counts(sessions: sessionmaker[Session]) -> tuple[int, int, int]:
    with sessions() as session:
        return (
            session.scalar(select(func.count()).select_from(ExtractionSchema)) or 0,
            session.scalar(select(func.count()).select_from(ExtractionSchemaVersion)) or 0,
            session.scalar(select(func.count()).select_from(AuditEvent)) or 0,
        )


def test_round_trip_preserves_order_and_settings(owner: TestClient, world: World) -> None:
    fields = [
        field("total", type="decimal", required=True, instructions="Grand total"),
        field("status", allowed_values=["paid", "open"]),
        field("due", type="date"),
    ]
    created = create(owner, world, fields)
    assert created.status_code == 201
    body = created.json()
    assert body["latest_version"]["version_number"] == 1
    fetched = owner.get(url(world, f"/{body['id']}")).json()
    assert fetched["latest_version"]["fields"] == fields
    listing = owner.get(url(world)).json()
    assert listing["next_cursor"] is None
    assert listing["items"][0]["field_count"] == 3
    assert listing["items"][0]["latest_version_number"] == 1


def test_empty_schema_is_allowed_and_listing_starts_empty(owner: TestClient, world: World) -> None:
    assert owner.get(url(world)).json() == {"items": [], "next_cursor": None}
    assert create(owner, world, []).status_code == 201


def test_validation_errors_name_the_field_and_write_nothing(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    fields = [
        field("a"),
        field("a"),
        field("Bad Key"),
        field("flag", type="boolean", allowed_values=["x"]),
        field("n", type="integer", allowed_values=["1", "one", "1"]),
        field("blank", display_name=" "),
        field("odd", type="table"),
    ]
    response = create(owner, world, fields)
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["code"] == "validation_failed"
    errors = {(e["path"], e["code"]) for e in detail["errors"]}
    assert errors == {
        ("fields[1].key", "duplicate_key"),
        ("fields[2].key", "invalid_key"),
        ("fields[3].allowed_values", "allowed_values_not_supported"),
        ("fields[4].allowed_values[1]", "invalid_allowed_value"),
        ("fields[4].allowed_values[2]", "invalid_allowed_value"),
        ("fields[5].display_name", "required"),
        ("fields[6].type", "invalid_type"),
    }
    assert counts(sessions) == (0, 0, 0)


def test_too_many_fields_and_blank_name(owner: TestClient, world: World) -> None:
    many = create(owner, world, [field(f"f{i}") for i in range(101)])
    assert many.json()["detail"]["errors"][0]["code"] == "too_many_fields"
    blank = owner.post(url(world), json={"name": "  ", "fields": []})
    assert blank.json()["detail"]["errors"][0] == {
        "path": "name",
        "code": "required",
        "message": "Enter a name.",
    }


def test_duplicate_name_is_a_conflict(owner: TestClient, world: World) -> None:
    assert create(owner, world, []).status_code == 201
    again = create(owner, world, [])
    assert again.status_code == 409
    assert again.json()["detail"]["code"] == "schema_name_taken"


def test_edit_creates_new_version_and_old_versions_are_unchanged(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("a")]).json()
    v1_id = created["latest_version"]["id"]
    edited = owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "fields": [field("a"), field("b", type="integer")]},
    )
    assert edited.status_code == 200
    assert edited.json()["latest_version"]["version_number"] == 2
    v1 = owner.get(url(world, f"/{created['id']}/versions/1")).json()
    assert v1["id"] == v1_id
    assert [f["key"] for f in v1["fields"]] == ["a"]
    versions = owner.get(url(world, f"/{created['id']}/versions")).json()
    assert [v["version_number"] for v in versions["items"]] == [2, 1]
    with sessions() as session:
        actions = sorted(session.scalars(select(AuditEvent.action)))
    assert actions == ["schema.created", "schema.version_created", "schema.version_created"]


def test_unchanged_save_creates_no_version(owner: TestClient, world: World) -> None:
    created = create(owner, world, [field("a")]).json()
    same = owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "fields": [field("a")]},
    )
    assert same.json()["latest_version"]["version_number"] == 1


def test_stale_edit_is_a_conflict(owner: TestClient, world: World) -> None:
    created = create(owner, world, [field("a")]).json()
    path = url(world, f"/{created['id']}")
    owner.put(path, json={"base_version_number": 1, "fields": [field("b")]})
    stale = owner.put(path, json={"base_version_number": 1, "fields": [field("c")]})
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "version_conflict"
    assert stale.json()["detail"]["latest_version_number"] == 2


def test_invalid_edit_writes_nothing(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("a")]).json()
    before = counts(sessions)
    bad = owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "name": "Renamed", "fields": [field("a"), field("a")]},
    )
    assert bad.status_code == 422
    assert counts(sessions) == before
    assert owner.get(url(world, f"/{created['id']}")).json()["name"] == "Invoice"


def test_rename_is_audited(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("a")]).json()
    renamed = owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "name": "Bill", "fields": [field("a")]},
    )
    assert renamed.json()["name"] == "Bill"
    assert renamed.json()["latest_version"]["version_number"] == 1
    with sessions() as session:
        assert "schema.renamed" in set(session.scalars(select(AuditEvent.action)))


def test_pagination(owner: TestClient, world: World) -> None:
    for i in range(3):
        create(owner, world, [], name=f"S{i}")
    first = owner.get(url(world), params={"limit": 2}).json()
    assert len(first["items"]) == 2 and first["next_cursor"]
    second = owner.get(url(world), params={"limit": 2, "cursor": first["next_cursor"]}).json()
    assert len(second["items"]) == 1 and second["next_cursor"] is None
    assert owner.get(url(world), params={"cursor": "junk"}).status_code == 422


def test_run_stays_pinned_to_its_version(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    from app.models import Document, DocumentVersion, ExtractionRun

    created = create(owner, world, [field("a")]).json()
    v1_id = uuid.UUID(created["latest_version"]["id"])
    with sessions() as session, session.begin():
        document = Document(workspace_id=world.project, title="d")
        session.add(document)
        session.flush()
        dv = DocumentVersion(
            workspace_id=world.project,
            document_id=document.id,
            version_number=1,
            status="ready",
            original_filename="d.pdf",
            content_type="application/pdf",
            size_bytes=1,
            object_key="k",
            sha256="0" * 64,
        )
        session.add(dv)
        session.flush()
        run = ExtractionRun(
            workspace_id=world.project,
            document_version_id=dv.id,
            schema_version_id=v1_id,
            status="queued",
        )
        session.add(run)
        session.flush()
        run_id = run.id
    owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "fields": [field("z", type="date")]},
    )
    with sessions() as session:
        pinned = session.get(ExtractionRun, run_id)
        assert pinned is not None
        version = session.get(ExtractionSchemaVersion, pinned.schema_version_id)
        assert version is not None
        assert [f["key"] for f in version.definition["fields"]] == ["a"]


def test_access_rules(sessions: sessionmaker[Session], world: World, owner: TestClient) -> None:
    created = create(owner, world, [field("a")]).json()
    path = url(world, f"/{created['id']}")
    body = {"base_version_number": 1, "fields": [field("b")]}

    anonymous = client_for(sessions, None)
    assert anonymous.get(url(world)).status_code == 401

    outsider = client_for(sessions, world.users["outsider"])
    assert outsider.get(url(world)).status_code == 404
    assert outsider.get(path).status_code == 404
    assert outsider.put(path, json=body).status_code == 404
    assert create(outsider, world, []).status_code == 404
    # An invalid body must not reveal that the project exists.
    assert create(outsider, world, [field("a"), field("a")]).status_code == 404

    admin = client_for(sessions, world.users["admin"])
    assert admin.put(path, json=body).status_code == 200

    for role in ("reviewer", "viewer"):
        member = client_for(sessions, world.users[role])
        assert member.get(path).status_code == 200
        assert member.get(url(world)).status_code == 200
        assert member.put(path, json=body).status_code == 404
        assert create(member, world, [], name="Other").status_code == 404


def test_other_projects_and_deleted_projects_are_hidden(
    sessions: sessionmaker[Session], world: World, owner: TestClient
) -> None:
    created = create(owner, world, [field("a")]).json()
    with sessions() as session, session.begin():
        other = Workspace(name="Q", slug="q")
        session.add(other)
        session.flush()
        session.add(
            WorkspaceMembership(workspace_id=other.id, user_id=world.users["owner"], role="owner")
        )
        other_id = other.id
    assert owner.get(f"/api/projects/{other_id}/schemas/{created['id']}").status_code == 404
    assert owner.get(url(world, f"/{uuid.uuid4()}")).status_code == 404
    assert owner.get(url(world, "/not-a-uuid")).status_code == 404
    with sessions() as session, session.begin():
        workspace = session.get(Workspace, world.project)
        assert workspace is not None
        workspace.deleted_at = func.now()
    assert owner.get(url(world)).status_code == 404
