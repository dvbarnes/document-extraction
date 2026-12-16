"""Project documents API: list/search/sort/paging, upload and delete (real PostgreSQL)."""

import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, select, text
from sqlalchemy.orm import Session, sessionmaker

from app.auth import get_current_user_id
from app.config import Settings, get_settings
from app.db import get_session
from app.documents import service as documents_service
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
from app.uploads.api import get_scanner, get_storage
from app.uploads.scanner import ScannerUnavailableError, ScanResult
from tests.test_uploads import VALID_PDF, FakeScanner, MemoryStorage

pytestmark = pytest.mark.db

NOW = datetime(2026, 6, 1, 12, 0, tzinfo=UTC)


@dataclass
class World:
    project: uuid.UUID
    other_project: uuid.UUID
    owner: uuid.UUID
    admin: uuid.UUID
    reviewer: uuid.UUID
    viewer: uuid.UUID
    outsider: uuid.UUID  # owner of the other project only
    stranger: uuid.UUID  # member of nothing


@pytest.fixture
def sessions(migrated_engine: Engine) -> Iterator[sessionmaker[Session]]:
    yield sessionmaker(bind=migrated_engine, expire_on_commit=False)
    with migrated_engine.begin() as connection:
        connection.execute(text("TRUNCATE audit_events, workspaces, users CASCADE"))


@pytest.fixture
def world(sessions: sessionmaker[Session]) -> World:
    with sessions() as session, session.begin():
        ws = Workspace(name="A", slug="a")
        other = Workspace(name="B", slug="b")
        names = ["owner", "admin", "reviewer", "viewer", "outsider", "stranger"]
        users = [User(email=f"{n}@example.com", display_name=n) for n in names]
        session.add_all([ws, other, *users])
        session.flush()
        roles = [(ws, 0, "owner"), (ws, 1, "admin"), (ws, 2, "reviewer"), (ws, 3, "viewer")]
        session.add_all(
            WorkspaceMembership(workspace_id=w.id, user_id=users[i].id, role=r) for w, i, r in roles
        )
        session.add(WorkspaceMembership(workspace_id=other.id, user_id=users[4].id, role="owner"))
        return World(ws.id, other.id, *(u.id for u in users))


@pytest.fixture
def settings() -> Settings:
    return get_settings().model_copy(update={"upload_max_bytes": 100_000})


@pytest.fixture
def storage() -> MemoryStorage:
    return MemoryStorage()


@pytest.fixture
def scanner() -> FakeScanner:
    return FakeScanner()


def make_client(
    sessions: sessionmaker[Session],
    settings: Settings,
    storage: MemoryStorage,
    scanner: FakeScanner,
    user_id: uuid.UUID | None,
) -> TestClient:
    app = create_app()

    def _session() -> Iterator[Session]:
        with sessions() as session:
            yield session

    app.dependency_overrides[get_session] = _session
    app.dependency_overrides[get_settings] = lambda: settings
    app.dependency_overrides[get_storage] = lambda: storage
    app.dependency_overrides[get_scanner] = lambda: scanner
    if user_id is not None:
        app.dependency_overrides[get_current_user_id] = lambda: user_id
    return TestClient(app)


@dataclass
class Clients:
    make: Any

    def __call__(self, user_id: uuid.UUID | None) -> TestClient:
        client: TestClient = self.make(user_id)
        return client


@pytest.fixture
def as_user(
    sessions: sessionmaker[Session],
    settings: Settings,
    storage: MemoryStorage,
    scanner: FakeScanner,
) -> Clients:
    return Clients(lambda uid: make_client(sessions, settings, storage, scanner, uid))


def seed(
    sessions: sessionmaker[Session],
    workspace_id: uuid.UUID,
    title: str,
    *,
    filename: str | None = None,
    size: int = 100,
    created_at: datetime = NOW,
    status: str = "ready",
    rejection_code: str | None = None,
) -> tuple[uuid.UUID, uuid.UUID]:
    """A document with one version. Returns (document_id, version_id)."""
    with sessions() as session, session.begin():
        document = Document(workspace_id=workspace_id, title=title, created_at=created_at)
        session.add(document)
        session.flush()
        version_id = uuid.uuid4()
        session.add(
            DocumentVersion(
                id=version_id,
                workspace_id=workspace_id,
                document_id=document.id,
                version_number=1,
                object_key=f"k/{version_id}",
                original_filename=filename or f"{title}.pdf",
                content_type="application/pdf",
                size_bytes=size,
                status=status,
                sha256="a" * 64 if status == "ready" else None,
                rejection_code=rejection_code,
                created_at=created_at,
            )
        )
        return document.id, version_id


def add_run(
    sessions: sessionmaker[Session], workspace_id: uuid.UUID, version_id: uuid.UUID
) -> None:
    with sessions() as session, session.begin():
        schema = ExtractionSchema(workspace_id=workspace_id, name=f"S{uuid.uuid4()}")
        session.add(schema)
        session.flush()
        sv = ExtractionSchemaVersion(
            workspace_id=workspace_id, schema_id=schema.id, version_number=1, definition={}
        )
        session.add(sv)
        session.flush()
        session.add(
            ExtractionRun(
                workspace_id=workspace_id, document_version_id=version_id, schema_version_id=sv.id
            )
        )


def base(world: World) -> str:
    return f"/api/projects/{world.project}/documents"


def titles(response: Any) -> list[str]:
    assert response.status_code == 200, response.text
    return [item["title"] for item in response.json()["items"]]


# --- list -------------------------------------------------------------------------


def test_empty_list_and_unauthenticated(world: World, as_user: Clients) -> None:
    assert as_user(world.viewer).get(base(world)).json() == {"items": [], "next_cursor": None}
    assert as_user(None).get(base(world)).status_code == 401


def test_list_shows_latest_version_and_rejection(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    doc_id, _ = seed(sessions, world.project, "Report", size=10)
    with sessions() as session, session.begin():
        session.add(
            DocumentVersion(
                workspace_id=world.project,
                document_id=doc_id,
                version_number=2,
                object_key="k/second",
                original_filename="report-v2.pdf",
                content_type="application/pdf",
                size_bytes=20,
                status="rejected",
                rejection_code="encrypted_pdf_unsupported",
            )
        )
    items = as_user(world.viewer).get(base(world)).json()["items"]
    assert len(items) == 1
    latest = items[0]["latest_version"]
    assert latest["version_number"] == 2
    assert latest["original_filename"] == "report-v2.pdf"
    assert latest["status"] == "rejected"
    assert latest["rejection"]["code"] == "encrypted_pdf_unsupported"
    assert latest["rejection"]["message"]


def test_default_order_is_newest_first(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    for i, name in enumerate(["old", "mid", "new"]):
        seed(sessions, world.project, name, created_at=NOW + timedelta(days=i))
    assert titles(as_user(world.reviewer).get(base(world))) == ["new", "mid", "old"]


def test_isolation_between_projects(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    other_doc, _ = seed(sessions, world.other_project, "secret")
    seed(sessions, world.project, "mine")
    assert titles(as_user(world.owner).get(base(world))) == ["mine"]
    other = as_user(world.owner).get(f"/api/projects/{world.other_project}/documents")
    assert other.status_code == 404
    assert as_user(world.stranger).get(base(world)).status_code == 404
    assert as_user(world.owner).get(f"/api/projects/{uuid.uuid4()}/documents").status_code == 404
    assert as_user(world.owner).delete(f"{base(world)}/{other_doc}").status_code == 404


def test_deleted_project_is_not_found(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    with sessions() as session, session.begin():
        session.execute(text("UPDATE workspaces SET deleted_at = now()"))
    assert as_user(world.owner).get(base(world)).status_code == 404


# --- query ------------------------------------------------------------------------


def test_search_matches_title_and_filename_literally(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    seed(sessions, world.project, "Quarterly Report", filename="q1.pdf")
    seed(sessions, world.project, "Other", filename="INVOICE-7.pdf")
    seed(sessions, world.project, "100% done", filename="a.pdf")
    seed(sessions, world.project, "a_b", filename="b.pdf")
    seed(sessions, world.project, "axb", filename="c.pdf")
    client = as_user(world.viewer)
    assert titles(client.get(base(world), params={"q": "quarterly"})) == ["Quarterly Report"]
    assert titles(client.get(base(world), params={"q": "invoice"})) == ["Other"]
    assert titles(client.get(base(world), params={"q": "%"})) == ["100% done"]
    assert titles(client.get(base(world), params={"q": "a_b"})) == ["a_b"]
    assert titles(client.get(base(world), params={"q": "  Report "})) == ["Quarterly Report"]
    assert client.get(base(world), params={"q": "x" * 201}).status_code == 422


def test_status_filter(world: World, as_user: Clients, sessions: sessionmaker[Session]) -> None:
    seed(sessions, world.project, "r", status="ready")
    seed(
        sessions, world.project, "j", status="rejected", rejection_code="encrypted_pdf_unsupported"
    )
    seed(sessions, world.project, "p", status="pending_upload")
    client = as_user(world.viewer)
    assert titles(client.get(base(world), params={"status": "rejected"})) == ["j"]
    both = titles(client.get(base(world), params={"status": "ready,pending_upload"}))
    assert sorted(both) == ["p", "r"]
    bad = client.get(base(world), params={"status": "ready,bogus"})
    assert bad.status_code == 422
    assert bad.json()["detail"]["code"] == "invalid_status"


def test_date_range(world: World, as_user: Clients, sessions: sessionmaker[Session]) -> None:
    seed(
        sessions, world.project, "before", created_at=datetime(2026, 5, 31, 23, 59, 59, tzinfo=UTC)
    )
    seed(sessions, world.project, "first", created_at=datetime(2026, 6, 1, 0, 0, tzinfo=UTC))
    seed(sessions, world.project, "last", created_at=datetime(2026, 6, 2, 23, 59, 59, tzinfo=UTC))
    seed(sessions, world.project, "after", created_at=datetime(2026, 6, 3, 0, 0, tzinfo=UTC))
    client = as_user(world.viewer)
    params = {"uploaded_from": "2026-06-01", "uploaded_to": "2026-06-02", "sort": "title"}
    assert titles(client.get(base(world), params=params)) == ["first", "last"]
    assert titles(client.get(base(world), params={"uploaded_to": "2026-05-31"})) == ["before"]
    inverted = client.get(
        base(world), params={"uploaded_from": "2026-06-02", "uploaded_to": "2026-06-01"}
    )
    assert inverted.status_code == 422
    assert inverted.json()["detail"]["code"] == "invalid_date_range"


@pytest.mark.parametrize("sort", ["uploaded_at", "title", "size"])
@pytest.mark.parametrize("order", ["asc", "desc"])
def test_sort_and_page_without_duplicates_or_gaps(
    world: World,
    as_user: Clients,
    sessions: sessionmaker[Session],
    sort: str,
    order: str,
) -> None:
    # Many ties: two distinct timestamps, titles and sizes.
    for i in range(9):
        seed(
            sessions,
            world.project,
            f"T{i % 3}",
            size=100 + (i % 2),
            created_at=NOW + timedelta(hours=i % 2),
        )
    client = as_user(world.viewer)
    everything = client.get(base(world), params={"sort": sort, "order": order, "limit": 100})
    all_ids = [i["id"] for i in everything.json()["items"]]
    assert len(all_ids) == 9
    seen: list[str] = []
    cursor = None
    while True:
        params: dict[str, Any] = {"sort": sort, "order": order, "limit": 2}
        if cursor:
            params["cursor"] = cursor
        body = client.get(base(world), params=params).json()
        seen += [i["id"] for i in body["items"]]
        cursor = body["next_cursor"]
        if cursor is None:
            break
    assert seen == all_ids
    items = everything.json()["items"]
    values = [
        {
            "uploaded_at": i["created_at"],
            "title": i["title"],
            "size": i["latest_version"]["size_bytes"],
        }[sort]
        for i in items
    ]
    assert values == sorted(values, reverse=order == "desc")


def test_default_orders_per_sort(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    seed(sessions, world.project, "b", size=1)
    seed(sessions, world.project, "a", size=2)
    client = as_user(world.viewer)
    assert titles(client.get(base(world), params={"sort": "title"})) == ["a", "b"]
    assert titles(client.get(base(world), params={"sort": "size"})) == ["a", "b"]


def test_cursor_is_bound_to_query(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    for name in "abc":
        seed(sessions, world.project, name)
    client = as_user(world.viewer)
    cursor = client.get(base(world), params={"limit": 1, "q": "a"}).json()["next_cursor"]
    assert cursor is None  # only one match, so use an unfiltered cursor instead
    cursor = client.get(base(world), params={"limit": 1}).json()["next_cursor"]
    assert cursor
    assert client.get(base(world), params={"limit": 1, "cursor": cursor}).status_code == 200
    for changed in ({"q": "a"}, {"sort": "title"}, {"order": "asc"}, {"status": "ready"}):
        response = client.get(base(world), params={"limit": 1, "cursor": cursor, **changed})
        assert response.status_code == 422, changed
        assert response.json()["detail"]["code"] == "invalid_cursor"
    for bad in ("not-a-cursor", "e30", ""):
        response = client.get(base(world), params={"cursor": bad})
        assert response.status_code == 422
        assert response.json()["detail"]["code"] == "invalid_cursor"


# --- upload -----------------------------------------------------------------------


def upload(
    client: TestClient,
    world: World,
    storage: MemoryStorage,
    *,
    content: bytes = VALID_PDF,
    filename: str = "invoice.pdf",
) -> tuple[dict[str, Any], Any]:
    started = client.post(
        base(world),
        json={"filename": filename, "size_bytes": len(content), "content_type": "application/pdf"},
    )
    assert started.status_code == 201, started.text
    body = started.json()
    key = f"workspaces/{world.project}/documents/{body['document_id']}/{body['version_id']}.pdf"
    storage.objects[key] = content
    return body, client.post(body["complete_url"])


def test_upload_and_complete(
    world: World,
    as_user: Clients,
    storage: MemoryStorage,
    sessions: sessionmaker[Session],
) -> None:
    client = as_user(world.reviewer)
    body, done = upload(client, world, storage)
    assert body["complete_url"] == (
        f"/api/projects/{world.project}/documents/{body['document_id']}"
        f"/versions/{body['version_id']}/complete"
    )
    assert body["upload_headers"] == {"Content-Type": "application/pdf"}
    assert done.status_code == 200, done.text
    assert done.json()["latest_version"]["status"] == "ready"
    assert done.json()["title"] == "invoice.pdf"
    assert titles(client.get(base(world))) == ["invoice.pdf"]
    with sessions() as session:
        actions = set(session.scalars(select(AuditEvent.action)))
    assert {"document_version.upload_initiated", "document_version.ready"} <= actions


def test_upload_errors(world: World, as_user: Clients) -> None:
    client = as_user(world.reviewer)

    def initiate(**over: Any) -> Any:
        payload = {"filename": "a.pdf", "size_bytes": 10, "content_type": "application/pdf"}
        return client.post(base(world), json={**payload, **over})

    assert initiate(filename="..").status_code == 400
    assert initiate(size_bytes=0).json()["detail"]["code"] == "empty_file"
    assert initiate(size_bytes=10**9).status_code == 413
    assert initiate(content_type="text/plain").status_code == 415


def test_upload_storage_unavailable(world: World, as_user: Clients, storage: MemoryStorage) -> None:
    storage.fail.add("presign_upload")
    response = as_user(world.reviewer).post(
        base(world), json={"filename": "a.pdf", "size_bytes": 10, "content_type": "application/pdf"}
    )
    assert response.status_code == 503


def test_complete_rejections(
    world: World, as_user: Clients, storage: MemoryStorage, scanner: FakeScanner
) -> None:
    client = as_user(world.reviewer)
    _, bad = upload(client, world, storage, content=b"not a pdf at all")
    assert bad.status_code == 422
    assert bad.json()["detail"]["code"] == "not_a_pdf"
    scanner.result = ScanResult(clean=False, signature="Eicar")
    _, infected = upload(client, world, storage)
    assert infected.status_code == 422
    assert infected.json()["detail"]["code"] == "malware_detected"
    listed = client.get(base(world)).json()["items"]
    assert {i["latest_version"]["status"] for i in listed} == {"rejected"}
    assert all(i["latest_version"]["rejection"]["message"] for i in listed)


def test_complete_file_missing_expired_and_unavailable(
    world: World,
    as_user: Clients,
    storage: MemoryStorage,
    scanner: FakeScanner,
    sessions: sessionmaker[Session],
) -> None:
    client = as_user(world.reviewer)
    started = client.post(
        base(world),
        json={"filename": "a.pdf", "size_bytes": len(VALID_PDF), "content_type": "application/pdf"},
    ).json()
    url = started["complete_url"]
    missing = client.post(url)
    assert (missing.status_code, missing.json()["detail"]["code"]) == (409, "file_missing")

    key = (
        f"workspaces/{world.project}/documents/{started['document_id']}/{started['version_id']}.pdf"
    )
    storage.objects[key] = VALID_PDF
    scanner.result = ScannerUnavailableError()
    assert client.post(url).status_code == 503
    scanner.result = ScanResult(clean=True)
    assert client.post(url).status_code == 200  # same version, retried

    expired = client.post(
        base(world),
        json={"filename": "b.pdf", "size_bytes": 5, "content_type": "application/pdf"},
    ).json()
    with sessions() as session, session.begin():
        session.execute(
            text(
                "UPDATE document_versions SET upload_expires_at = now() - interval '1 hour' "
                "WHERE id = :id"
            ),
            {"id": expired["version_id"]},
        )
    gone = client.post(expired["complete_url"])
    assert (gone.status_code, gone.json()["detail"]["code"]) == (410, "upload_expired")


def test_upload_requires_upload_role_and_membership(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    payload = {"filename": "a.pdf", "size_bytes": 10, "content_type": "application/pdf"}
    for user in (world.viewer, world.stranger, world.outsider):
        assert as_user(user).post(base(world), json=payload).status_code == 404
    assert as_user(None).post(base(world), json=payload).status_code == 401
    for user in (world.owner, world.admin, world.reviewer):
        assert as_user(user).post(base(world), json=payload).status_code == 201

    doc_id, version_id = seed(sessions, world.other_project, "x")
    url = f"/api/projects/{world.project}/documents/{doc_id}/versions/{version_id}/complete"
    assert as_user(world.reviewer).post(url).status_code == 404
    # Not even the other project's own owner can complete it through this project.
    assert as_user(world.outsider).post(url).status_code == 404
    mismatched = (
        f"/api/projects/{world.other_project}/documents/{uuid.uuid4()}"
        f"/versions/{version_id}/complete"
    )
    assert as_user(world.outsider).post(mismatched).status_code == 404


# --- delete -----------------------------------------------------------------------


@pytest.mark.parametrize("role", ["owner", "admin"])
def test_delete_removes_rows_files_and_audits(
    world: World,
    as_user: Clients,
    storage: MemoryStorage,
    sessions: sessionmaker[Session],
    role: str,
) -> None:
    client = as_user(getattr(world, role))
    uploaded, done = upload(as_user(world.reviewer), world, storage, filename="gone.pdf")
    assert done.status_code == 200
    key = (
        f"workspaces/{world.project}/documents/{uploaded['document_id']}"
        f"/{uploaded['version_id']}.pdf"
    )
    response = client.delete(f"{base(world)}/{uploaded['document_id']}")
    assert response.status_code == 204
    assert storage.deleted == [key]
    with sessions() as session:
        assert session.scalars(select(Document)).all() == []
        assert session.scalars(select(DocumentVersion)).all() == []
        event = session.scalars(
            select(AuditEvent).where(AuditEvent.action == "document.deleted")
        ).one()
    assert event.actor_user_id == getattr(world, role)
    assert event.target_id == uuid.UUID(uploaded["document_id"])
    assert event.details == {
        "title": "gone.pdf",
        "version_count": 1,
        "filenames": ["gone.pdf"],
    }
    assert client.delete(f"{base(world)}/{uploaded['document_id']}").status_code == 404
    # Completing the deleted version is a 404 too.
    assert as_user(world.reviewer).post(uploaded["complete_url"]).status_code == 404


def test_delete_is_denied_below_admin(
    world: World, as_user: Clients, sessions: sessionmaker[Session]
) -> None:
    doc_id, _ = seed(sessions, world.project, "keep")
    for user in (world.reviewer, world.viewer, world.stranger, world.outsider):
        assert as_user(user).delete(f"{base(world)}/{doc_id}").status_code == 404
    assert as_user(None).delete(f"{base(world)}/{doc_id}").status_code == 401
    assert titles(as_user(world.owner).get(base(world))) == ["keep"]


def test_delete_refused_when_document_has_runs(
    world: World, as_user: Clients, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    doc_id, version_id = seed(sessions, world.project, "used")
    add_run(sessions, world.project, version_id)
    response = as_user(world.owner).delete(f"{base(world)}/{doc_id}")
    assert response.status_code == 409
    assert response.json()["detail"] == {
        "code": "document_in_use",
        "message": "This document has extraction runs and can't be deleted.",
    }
    assert storage.deleted == []
    with sessions() as session:
        assert len(session.scalars(select(Document)).all()) == 1
        assert len(session.scalars(select(DocumentVersion)).all()) == 1
        assert (
            session.scalars(select(AuditEvent).where(AuditEvent.action == "document.deleted")).all()
            == []
        )


def test_run_created_during_delete_gives_409(
    world: World,
    as_user: Clients,
    storage: MemoryStorage,
    sessions: sessionmaker[Session],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    doc_id, version_id = seed(sessions, world.project, "race")

    def racing_check(session: Session, document_id: uuid.UUID) -> bool:
        add_run(sessions, world.project, version_id)  # commits on another connection
        return False

    monkeypatch.setattr(documents_service, "_has_runs", racing_check)
    response = as_user(world.owner).delete(f"{base(world)}/{doc_id}")
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "document_in_use"
    with sessions() as session:
        assert len(session.scalars(select(Document)).all()) == 1
    assert storage.deleted == []


def test_storage_failure_on_delete_still_succeeds(
    world: World, as_user: Clients, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    doc_id, _ = seed(sessions, world.project, "x")
    storage.fail.add("delete")
    assert as_user(world.owner).delete(f"{base(world)}/{doc_id}").status_code == 204
    with sessions() as session:
        assert session.scalars(select(Document)).all() == []


def test_migration_index_exists(sessions: sessionmaker[Session]) -> None:
    with sessions() as session:
        names = set(
            session.scalars(text("SELECT indexname FROM pg_indexes WHERE tablename='documents'"))
        )
    assert "ix_documents_workspace_listing" in names
