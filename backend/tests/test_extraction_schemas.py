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
    Document,
    DocumentVersion,
    ExtractionRun,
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


def field(name: str = "Invoice number", **overrides: Any) -> dict[str, Any]:
    """A new field as the editor sends it: no ``id``."""
    return {
        "display_name": name,
        "instructions": "",
        "type": "string",
        "required": False,
        **overrides,
    }


def names(fields: list[dict[str, Any]]) -> list[str]:
    return [f["display_name"] for f in fields]


def without_ids(fields: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{k: v for k, v in f.items() if k != "id"} for f in fields]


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


def add_run(
    sessions: sessionmaker[Session], world: World, schema_version_id: uuid.UUID
) -> uuid.UUID:
    """Insert a queued extraction run of a new document against a schema version."""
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
            schema_version_id=schema_version_id,
            status="queued",
        )
        session.add(run)
        session.flush()
        return run.id


def test_round_trip_preserves_order_and_settings(owner: TestClient, world: World) -> None:
    fields = [
        field("Total", type="decimal", required=True, instructions="Grand total"),
        field("Status", instructions="Paid or open", max_length=40),
        field("Due", type="date"),
    ]
    created = create(owner, world, fields)
    assert created.status_code == 201
    body = created.json()
    assert body["latest_version"]["version_number"] == 1
    fetched = owner.get(url(world, f"/{body['id']}")).json()["latest_version"]["fields"]
    # Fields without a limit come back with max_length null.
    assert without_ids(fetched) == [{"max_length": None, **f} for f in fields]
    # The server assigns every field a distinct UUID.
    ids = [uuid.UUID(f["id"]) for f in fetched]
    assert len(set(ids)) == 3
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
        field("A"),
        field(" "),
        field("Odd", type="table"),
        field("Long", instructions="x" * 501),
        field("y" * 51),
        field("Chosen id", id=str(uuid.uuid4())),
    ]
    response = create(owner, world, fields)
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["code"] == "validation_failed"
    errors = {(e["path"], e["code"]) for e in detail["errors"]}
    assert errors == {
        ("fields[1].display_name", "required"),
        ("fields[2].type", "invalid_type"),
        ("fields[3].instructions", "too_long"),
        ("fields[4].display_name", "too_long"),
        # A client can't choose ids: a new schema has no existing fields.
        ("fields[5].id", "unknown_field_id"),
    }
    assert counts(sessions) == (0, 0, 0)


def test_limits_are_inclusive(owner: TestClient, world: World) -> None:
    """A 50-character name and display name and 500-character instructions are accepted."""
    fields = [field("y" * 50, instructions="x" * 500)]
    assert create(owner, world, fields, name="n" * 50).status_code == 201


def test_schema_name_is_at_most_50_characters(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    too_long = create(owner, world, [], name="n" * 51)
    assert too_long.status_code == 422
    assert too_long.json()["detail"]["errors"] == [
        {"path": "name", "code": "too_long", "message": "At most 50 characters."}
    ]
    assert counts(sessions) == (0, 0, 0)
    # Surrounding spaces are trimmed before the limit applies.
    assert create(owner, world, [], name=f"  {'n' * 50}  ").status_code == 201
    created = create(owner, world, [], name="Short").json()
    renamed = owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "name": "r" * 51, "fields": []},
    )
    assert renamed.status_code == 422
    assert renamed.json()["detail"]["errors"][0]["path"] == "name"


def test_string_fields_can_have_a_max_length_or_none(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(
        owner,
        world,
        [field("Code", max_length=12), field("Notes"), field("Total", type="decimal")],
    )
    assert created.status_code == 201, created.text
    fields = created.json()["latest_version"]["fields"]
    assert [f["max_length"] for f in fields] == [12, None, None]
    with sessions() as session:
        stored = session.scalars(select(ExtractionSchemaVersion.definition)).one()["fields"]
    # Only a set limit is stored; an unrestricted string has no key at all.
    assert stored[0]["max_length"] == 12
    assert "max_length" not in stored[1] and "max_length" not in stored[2]

    path = url(world, f"/{created.json()['id']}")
    same = owner.put(path, json={"base_version_number": 1, "fields": fields})
    assert same.json()["latest_version"]["version_number"] == 1
    changed = [{**fields[0], "max_length": None}, *fields[1:]]
    saved = owner.put(path, json={"base_version_number": 1, "fields": changed})
    assert saved.json()["latest_version"]["version_number"] == 2
    assert saved.json()["latest_version"]["fields"][0]["max_length"] is None


def test_max_length_must_be_in_range_and_only_on_strings(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    response = create(
        owner,
        world,
        [
            field("A", max_length=0),
            field("B", max_length=10_001),
            field("C", type="date", max_length=10),
            field("D", max_length=1),
            field("E", max_length=10_000),
        ],
    )
    assert response.status_code == 422
    errors = response.json()["detail"]["errors"]
    assert [(e["path"], e["code"]) for e in errors] == [
        ("fields[0].max_length", "invalid_max_length"),
        ("fields[1].max_length", "invalid_max_length"),
        ("fields[2].max_length", "invalid_max_length"),
    ]
    assert errors[2]["message"] == "Only string fields can have a maximum length."
    assert counts(sessions) == (0, 0, 0)


def test_too_many_fields_and_blank_name(owner: TestClient, world: World) -> None:
    many = create(owner, world, [field(f"F{i}") for i in range(101)])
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
    created = create(owner, world, [field("A")]).json()
    v1_id = created["latest_version"]["id"]
    a = created["latest_version"]["fields"][0]
    edited = owner.put(
        url(world, f"/{created['id']}"),
        json={
            "base_version_number": 1,
            "fields": [{**a, "display_name": "A renamed"}, field("B", type="integer")],
        },
    )
    assert edited.status_code == 200
    v2 = edited.json()["latest_version"]
    assert v2["version_number"] == 2
    # Renaming keeps the field's id; the new field gets a new one.
    assert v2["fields"][0]["id"] == a["id"]
    assert v2["fields"][1]["id"] not in {a["id"], None}
    v1 = owner.get(url(world, f"/{created['id']}/versions/1")).json()
    assert v1["id"] == v1_id
    assert names(v1["fields"]) == ["A"]
    versions = owner.get(url(world, f"/{created['id']}/versions")).json()
    assert [v["version_number"] for v in versions["items"]] == [2, 1]
    with sessions() as session:
        actions = sorted(session.scalars(select(AuditEvent.action)))
    assert actions == ["schema.created", "schema.version_created", "schema.version_created"]


def test_unchanged_save_creates_no_version(owner: TestClient, world: World) -> None:
    created = create(owner, world, [field("A")]).json()
    same = owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "fields": created["latest_version"]["fields"]},
    )
    assert same.json()["latest_version"]["version_number"] == 1


def test_field_ids_must_come_from_the_version_being_edited(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("A")]).json()
    a = created["latest_version"]["fields"][0]
    before = counts(sessions)
    bad = owner.put(
        url(world, f"/{created['id']}"),
        json={
            "base_version_number": 1,
            "fields": [a, a, field("B", id=str(uuid.uuid4()))],
        },
    )
    assert bad.status_code == 422
    errors = {(e["path"], e["code"]) for e in bad.json()["detail"]["errors"]}
    assert errors == {
        ("fields[1].id", "duplicate_field_id"),
        ("fields[2].id", "unknown_field_id"),
    }
    assert counts(sessions) == before


def test_stale_edit_is_a_conflict(owner: TestClient, world: World) -> None:
    created = create(owner, world, [field("A")]).json()
    path = url(world, f"/{created['id']}")
    owner.put(path, json={"base_version_number": 1, "fields": [field("B")]})
    stale = owner.put(path, json={"base_version_number": 1, "fields": [field("C")]})
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "version_conflict"
    assert stale.json()["detail"]["latest_version_number"] == 2


def test_invalid_edit_writes_nothing(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("A")]).json()
    before = counts(sessions)
    bad = owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "name": "Renamed", "fields": [field(" ")]},
    )
    assert bad.status_code == 422
    assert counts(sessions) == before
    assert owner.get(url(world, f"/{created['id']}")).json()["name"] == "Invoice"


def test_rename_is_audited(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("A")]).json()
    renamed = owner.put(
        url(world, f"/{created['id']}"),
        json={
            "base_version_number": 1,
            "name": "Bill",
            "fields": created["latest_version"]["fields"],
        },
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


def test_list_sorts_and_filters_by_name(owner: TestClient, world: World) -> None:
    # Created in this order, so "Contract" is the most recently updated.
    create(owner, world, [field("A"), field("B"), field("C")], name="Invoice (US)")
    receipt = create(owner, world, [field("A")], name="Receipt").json()
    create(owner, world, [field("A"), field("B")], name="Contract")
    owner.put(
        url(world, f"/{receipt['id']}"),
        json={"base_version_number": 1, "fields": [field("Z")]},
    )

    def listed(**params: Any) -> list[str]:
        response = owner.get(url(world), params=params)
        assert response.status_code == 200, response.text
        return [item["name"] for item in response.json()["items"]]

    assert listed() == ["Receipt", "Contract", "Invoice (US)"]
    assert listed(sort="name") == ["Contract", "Invoice (US)", "Receipt"]
    assert listed(sort="name", order="desc") == ["Receipt", "Invoice (US)", "Contract"]
    assert listed(sort="fields") == ["Invoice (US)", "Contract", "Receipt"]
    assert listed(sort="version")[0] == "Receipt"
    assert listed(q="  ice ") == ["Invoice (US)"]
    assert listed(q="RECEIPT") == ["Receipt"]
    # LIKE wildcards in the search are matched literally.
    assert listed(q="%") == []
    assert listed(q="(US)") == ["Invoice (US)"]
    assert owner.get(url(world), params={"sort": "nope"}).status_code == 422


def test_list_cursor_pages_through_a_sort_and_belongs_to_its_query(
    owner: TestClient, world: World
) -> None:
    for name in ("D", "B", "E", "A", "C"):
        create(owner, world, [], name=name)
    seen: list[str] = []
    cursor = None
    while True:
        params: dict[str, Any] = {"sort": "name", "limit": 2}
        if cursor:
            params["cursor"] = cursor
        body = owner.get(url(world), params=params).json()
        seen += [item["name"] for item in body["items"]]
        cursor = body["next_cursor"]
        if cursor is None:
            break
    assert seen == ["A", "B", "C", "D", "E"]

    first = owner.get(url(world), params={"sort": "name", "limit": 2}).json()
    for other in (
        {"sort": "updated_at"},
        {"sort": "name", "order": "desc"},
        {"sort": "name", "q": "a"},
    ):
        response = owner.get(url(world), params={**other, "cursor": first["next_cursor"]})
        assert response.status_code == 422
        assert response.json()["detail"]["code"] == "invalid_cursor"


def test_run_stays_pinned_to_its_version(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("A")]).json()
    run_id = add_run(sessions, world, uuid.UUID(created["latest_version"]["id"]))
    owner.put(
        url(world, f"/{created['id']}"),
        json={"base_version_number": 1, "fields": [field("Z", type="date")]},
    )
    with sessions() as session:
        pinned = session.get(ExtractionRun, run_id)
        assert pinned is not None
        version = session.get(ExtractionSchemaVersion, pinned.schema_version_id)
        assert version is not None
        assert names(version.definition["fields"]) == ["A"]


def test_access_rules(sessions: sessionmaker[Session], world: World, owner: TestClient) -> None:
    created = create(owner, world, [field("A")]).json()
    path = url(world, f"/{created['id']}")
    body = {"base_version_number": 1, "fields": [field("B")]}

    anonymous = client_for(sessions, None)
    assert anonymous.get(url(world)).status_code == 401

    outsider = client_for(sessions, world.users["outsider"])
    assert outsider.get(url(world)).status_code == 404
    assert outsider.get(path).status_code == 404
    assert outsider.put(path, json=body).status_code == 404
    assert create(outsider, world, []).status_code == 404
    # An invalid body must not reveal that the project exists.
    assert create(outsider, world, [field(" ")]).status_code == 404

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
    created = create(owner, world, [field("A")]).json()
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


def test_delete_removes_the_schema_and_its_versions(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("A")]).json()
    path = url(world, f"/{created['id']}")
    owner.put(path, json={"base_version_number": 1, "fields": [field("B")]})
    _, _, audit_before = counts(sessions)

    assert owner.delete(path).status_code == 204
    assert counts(sessions) == (0, 0, audit_before + 1)
    with sessions() as session:
        event = session.scalars(
            select(AuditEvent).where(AuditEvent.action == "schema.deleted")
        ).one()
        assert event.target_id == uuid.UUID(created["id"])
        assert event.actor_user_id == world.users["owner"]
        assert event.details == {"name": "Invoice", "version_count": 2}
    assert owner.get(path).status_code == 404
    assert owner.delete(path).status_code == 404
    assert owner.get(url(world)).json()["items"] == []
    # The name is free again.
    assert create(owner, world, []).status_code == 201


def test_a_schema_used_by_a_run_cannot_be_deleted(
    owner: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    created = create(owner, world, [field("A")]).json()
    path = url(world, f"/{created['id']}")
    # The run used version 1; the schema has moved on to version 2 since.
    add_run(sessions, world, uuid.UUID(created["latest_version"]["id"]))
    owner.put(path, json={"base_version_number": 1, "fields": [field("B")]})
    before = counts(sessions)

    response = owner.delete(path)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "schema_in_use"
    assert counts(sessions) == before


def test_delete_access_rules(
    sessions: sessionmaker[Session], world: World, owner: TestClient
) -> None:
    path = url(world, f"/{create(owner, world, [field('A')]).json()['id']}")
    assert client_for(sessions, None).delete(path).status_code == 401
    for role in ("outsider", "reviewer", "viewer"):
        assert client_for(sessions, world.users[role]).delete(path).status_code == 404
    assert owner.delete(url(world, f"/{uuid.uuid4()}")).status_code == 404
    assert owner.delete(url(world, "/not-a-uuid")).status_code == 404
    assert counts(sessions)[0] == 1

    with sessions() as session, session.begin():
        other = Workspace(name="Q", slug="q")
        session.add(other)
        session.flush()
        session.add(
            WorkspaceMembership(workspace_id=other.id, user_id=world.users["owner"], role="owner")
        )
        other_id = other.id
    schema_id = path.rsplit("/", 1)[1]
    assert owner.delete(f"/api/projects/{other_id}/schemas/{schema_id}").status_code == 404

    admin = client_for(sessions, world.users["admin"])
    assert admin.delete(path).status_code == 204
