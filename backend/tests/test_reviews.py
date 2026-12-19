"""Review API: current run, drafts, approval, conflicts, roles, re-run (real PostgreSQL)."""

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
from app.config import get_settings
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
    FieldResult,
    ReviewRevision,
    User,
    Workspace,
    WorkspaceMembership,
)
from app.uploads.api import get_storage
from tests.test_uploads import MemoryStorage

pytestmark = pytest.mark.db

T0 = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
NAME, DUE, PAID, TOTAL = (str(uuid.uuid4()) for _ in range(4))
FIELDS = [
    {
        "id": NAME,
        "display_name": "Vendor",
        "instructions": "",
        "type": "string",
        "required": True,
        "max_length": 10,
    },
    {"id": DUE, "display_name": "Due date", "instructions": "", "type": "date", "required": False},
    {"id": PAID, "display_name": "Paid", "instructions": "", "type": "boolean", "required": False},
    {"id": TOTAL, "display_name": "Total", "instructions": "", "type": "decimal", "required": True},
]
BBOX = {"x": 72, "y": 100, "width": 200, "height": 14}
EVIDENCE = {
    "format_version": 1,
    "page": 2,
    "quote": "Acme Ltd",
    "source": "native",
    "bbox": BBOX,
    "page_width": 612,
    "page_height": 792,
}


@dataclass
class World:
    project: uuid.UUID
    other_project: uuid.UUID
    document: uuid.UUID
    version: uuid.UUID
    schema: uuid.UUID
    schema_version: uuid.UUID
    run: uuid.UUID
    users: dict[str, uuid.UUID]


@pytest.fixture
def sessions(migrated_engine: Engine) -> Iterator[sessionmaker[Session]]:
    yield sessionmaker(bind=migrated_engine, expire_on_commit=False)
    with migrated_engine.begin() as connection:
        connection.execute(text("TRUNCATE audit_events, workspaces, users CASCADE"))


def add_run(
    session: Session, w_id: uuid.UUID, version: uuid.UUID, sv: uuid.UUID, status: str, at: datetime
) -> ExtractionRun:
    run = ExtractionRun(
        workspace_id=w_id,
        document_version_id=version,
        schema_version_id=sv,
        status=status,
        created_at=at,
        completed_at=at if status == "ready_for_review" else None,
        error_code="boom" if status == "failed" else None,
        error_message="It broke." if status == "failed" else None,
    )
    session.add(run)
    session.flush()
    return run


@pytest.fixture
def world(sessions: sessionmaker[Session]) -> World:
    with sessions() as session, session.begin():
        ws, other = Workspace(name="A", slug="a"), Workspace(name="B", slug="b")
        names = ["owner", "admin", "reviewer", "viewer", "outsider", "stranger"]
        users = {n: User(email=f"{n}@example.com", display_name=n) for n in names}
        session.add_all([ws, other, *users.values()])
        session.flush()
        for n, role in (("owner", "owner"), ("admin", "admin"), ("reviewer", "reviewer")):
            session.add(WorkspaceMembership(workspace_id=ws.id, user_id=users[n].id, role=role))
        session.add(
            WorkspaceMembership(workspace_id=ws.id, user_id=users["viewer"].id, role="viewer")
        )
        session.add(
            WorkspaceMembership(workspace_id=other.id, user_id=users["outsider"].id, role="owner")
        )
        document = Document(workspace_id=ws.id, title="Invoice 7")
        schema = ExtractionSchema(workspace_id=ws.id, name="Invoice")
        session.add_all([document, schema])
        session.flush()
        version = DocumentVersion(
            workspace_id=ws.id,
            document_id=document.id,
            version_number=1,
            object_key=f"k/{uuid.uuid4()}",
            original_filename="invoice-7.pdf",
            content_type="application/pdf",
            size_bytes=10,
            sha256="a" * 64,
            status="ready",
        )
        sv = ExtractionSchemaVersion(
            workspace_id=ws.id,
            schema_id=schema.id,
            version_number=1,
            definition={"format_version": 1, "fields": FIELDS},
        )
        session.add_all([version, sv])
        session.flush()
        run = add_run(session, ws.id, version.id, sv.id, "ready_for_review", T0)
        results = [
            (NAME, "Acme Ltd", "0.9100", EVIDENCE),
            (DUE, "2026-13-45", "0.5000", {"page": 3, "quote": "Due: soon"}),
            (PAID, None, None, None),
            (
                TOTAL,
                "100.50",
                "0.8000",
                {**EVIDENCE, "bbox": {"x": -5, "y": 0, "width": 9, "height": 9}},
            ),
        ]
        for key, value, conf, evidence in results:
            session.add(
                FieldResult(
                    workspace_id=ws.id,
                    run_id=run.id,
                    field_key=key,
                    value=value,
                    confidence=conf,
                    evidence=evidence,
                )
            )
        return World(
            ws.id,
            other.id,
            document.id,
            version.id,
            schema.id,
            sv.id,
            run.id,
            {n: u.id for n, u in users.items()},
        )


class Sent:
    def __init__(self) -> None:
        self.ids: list[uuid.UUID] = []

    def __call__(self, run_id: uuid.UUID, countdown: int = 0) -> None:
        self.ids.append(run_id)


@pytest.fixture
def sent() -> Sent:
    return Sent()


@pytest.fixture
def storage() -> MemoryStorage:
    return MemoryStorage()


@pytest.fixture
def as_user(sessions: sessionmaker[Session], sent: Sent, storage: MemoryStorage) -> Any:
    def make(user_id: uuid.UUID | None) -> TestClient:
        app = create_app()

        def _session() -> Iterator[Session]:
            with sessions() as session:
                yield session

        app.dependency_overrides[get_session] = _session
        app.dependency_overrides[get_storage] = lambda: storage
        app.dependency_overrides[get_sender] = lambda: sent
        app.dependency_overrides[get_settings] = get_settings
        if user_id is not None:
            app.dependency_overrides[get_current_user_id] = lambda: user_id
        return TestClient(app)

    return make


def url(w: World, suffix: str = "") -> str:
    return f"/api/projects/{w.project}/documents/{w.document}/review{suffix}"


def body(w: World, base: int = 0, **values: Any) -> dict[str, Any]:
    full = {NAME: "Acme Ltd", DUE: "2026-01-31", PAID: True, TOTAL: "100.50", **values}
    return {"run_id": str(w.run), "base_revision_number": base, "values": full}


def test_get_review_shows_suggestions_evidence_and_problems(as_user: Any, world: World) -> None:
    response = as_user(world.users["reviewer"]).get(url(world))
    assert response.status_code == 200
    data = response.json()
    assert (data["title"], data["file_name"], data["can_edit"]) == (
        "Invoice 7",
        "invoice-7.pdf",
        True,
    )
    assert data["run"]["schema_name"] == "Invoice" and data["run"]["schema_version_number"] == 1
    assert data["revision"] is None and data["rerun"] is None
    by_id = {f["id"]: f for f in data["fields"]}
    assert [f["id"] for f in data["fields"]] == [NAME, DUE, PAID, TOTAL]
    assert by_id[NAME]["evidence"]["bbox"] == BBOX
    assert by_id[NAME]["confidence"] == "0.9100" or float(by_id[NAME]["confidence"]) == 0.91
    # Page and quote without coordinates: no bbox is invented.
    assert by_id[DUE]["evidence"]["page"] == 3 and by_id[DUE]["evidence"]["bbox"] is None
    assert by_id[DUE]["error"]["code"] == "invalid_type"
    assert by_id[PAID]["missing"] is True and by_id[PAID]["evidence"] is None
    # A rectangle outside the page is dropped, the page is kept.
    assert by_id[TOTAL]["evidence"]["bbox"] is None and by_id[TOTAL]["evidence"]["page"] == 2
    assert not any(f["edited"] for f in data["fields"])


def test_viewer_reads_but_cannot_write(as_user: Any, world: World) -> None:
    client = as_user(world.users["viewer"])
    assert client.get(url(world)).json()["can_edit"] is False
    assert client.put(url(world), json=body(world)).status_code == 404
    assert client.post(url(world, "/approve"), json=body(world)).status_code == 404
    assert client.post(url(world, "/rerun"), json={}).status_code == 404


def test_inaccessible_records_are_404(as_user: Any, world: World) -> None:
    for who in ("outsider", "stranger"):
        client = as_user(world.users[who])
        assert client.get(url(world)).status_code == 404
        assert client.put(url(world), json=body(world)).status_code == 404
        assert client.get(url(world, "/file")).status_code == 404
    client = as_user(world.users["owner"])
    other = f"/api/projects/{world.project}/documents/{uuid.uuid4()}/review"
    assert client.get(other).status_code == 404
    wrong = f"/api/projects/{world.other_project}/documents/{world.document}/review"
    assert client.get(wrong).status_code == 404


def test_anonymous_is_401(as_user: Any, world: World) -> None:
    assert as_user(None).get(url(world)).status_code == 401


def test_save_appends_numbered_draft_revisions(
    as_user: Any, world: World, sessions: sessionmaker[Session]
) -> None:
    client = as_user(world.users["reviewer"])
    first = client.put(url(world), json=body(world, 0, **{NAME: "Acme"}))
    assert first.status_code == 200
    data = first.json()
    assert data["revision"]["revision_number"] == 1 and data["revision"]["status"] == "draft"
    vendor = next(f for f in data["fields"] if f["id"] == NAME)
    assert vendor["value"] == "Acme" and vendor["suggestion"] == "Acme Ltd" and vendor["edited"]
    second = client.put(url(world), json=body(world, 1, **{NAME: "Acme Co"}))
    assert second.json()["revision"]["revision_number"] == 2
    with sessions() as session:
        revisions = session.scalars(
            select(ReviewRevision).order_by(ReviewRevision.revision_number)
        ).all()
        assert [r.revision_number for r in revisions] == [1, 2]
        assert revisions[0].values["fields"][NAME] == "Acme"  # never rewritten
        actions = session.scalars(select(AuditEvent.action).order_by(AuditEvent.occurred_at)).all()
        assert actions == ["review.draft_saved", "review.draft_saved"]


def test_a_save_is_not_an_approval_and_approval_is_separate(as_user: Any, world: World) -> None:
    client = as_user(world.users["admin"])
    saved = client.put(url(world), json=body(world, 0)).json()
    assert saved["revision"]["status"] == "draft"
    approved = client.post(url(world, "/approve"), json=body(world, 1))
    assert approved.status_code == 200
    assert approved.json()["revision"] == {
        **approved.json()["revision"],
        "revision_number": 2,
        "status": "approved",
    }
    # Editing after approval starts a new draft revision.
    again = client.put(url(world), json=body(world, 2, **{NAME: "Other"}))
    assert again.json()["revision"]["status"] == "draft"


def test_stale_revision_and_replaced_run_are_409(
    as_user: Any, world: World, sessions: sessionmaker[Session]
) -> None:
    client = as_user(world.users["reviewer"])
    assert client.put(url(world), json=body(world, 0)).status_code == 200
    stale = client.put(url(world), json=body(world, 0))
    assert (stale.status_code, stale.json()["detail"]["code"]) == (409, "stale_revision")
    # A newer run finishes and replaces the current one.
    with sessions() as session, session.begin():
        add_run(
            session,
            world.project,
            world.version,
            world.schema_version,
            "ready_for_review",
            T0 + timedelta(hours=1),
        )
    replaced = client.put(url(world), json=body(world, 1))
    assert (replaced.status_code, replaced.json()["detail"]["code"]) == (409, "run_replaced")
    assert client.post(url(world, "/approve"), json=body(world, 1)).status_code == 409
    # The page now shows the new run, without the old run's edits.
    data = client.get(url(world)).json()
    assert data["run"]["id"] != str(world.run) and data["revision"] is None


def test_draft_enforces_length_but_not_required_or_type(as_user: Any, world: World) -> None:
    client = as_user(world.users["reviewer"])
    too_long = client.put(url(world), json=body(world, 0, **{NAME: "x" * 11}))
    assert too_long.status_code == 422
    detail = too_long.json()["detail"]
    assert detail["code"] == "validation_failed"
    assert detail["errors"] == [
        {"path": NAME, "code": "too_long", "message": "At most 10 characters."}
    ]
    unknown = client.put(url(world), json=body(world, 0, **{str(uuid.uuid4()): "x"}))
    assert (
        unknown.status_code == 422
        and unknown.json()["detail"]["errors"][0]["code"] == "unknown_field"
    )
    loose = client.put(url(world), json=body(world, 0, **{DUE: "next week", TOTAL: None}))
    assert loose.status_code == 200
    fields = {f["id"]: f for f in loose.json()["fields"]}
    assert fields[DUE]["error"]["code"] == "invalid_type" and fields[TOTAL]["missing"]


def test_approve_requires_valid_and_required_values(
    as_user: Any, world: World, sessions: sessionmaker[Session]
) -> None:
    client = as_user(world.users["reviewer"])
    bad = client.post(
        url(world, "/approve"), json=body(world, 0, **{DUE: "next week", TOTAL: " ", PAID: "yes"})
    )
    assert bad.status_code == 422
    codes = {(e["path"], e["code"]) for e in bad.json()["detail"]["errors"]}
    assert codes == {(DUE, "invalid_type"), (TOTAL, "required"), (PAID, "invalid_type")}
    with sessions() as session:
        assert session.scalars(select(ReviewRevision)).all() == []
    ok = client.post(url(world, "/approve"), json=body(world, 0))
    assert ok.status_code == 200 and ok.json()["revision"]["status"] == "approved"


def test_approve_checks_fields_left_out_of_the_request(as_user: Any, world: World) -> None:
    client = as_user(world.users["reviewer"])
    partial = {"run_id": str(world.run), "base_revision_number": 0, "values": {NAME: "Acme"}}
    response = client.post(url(world, "/approve"), json=partial)
    # The suggestion for the due date is invalid, so approval is refused.
    assert response.status_code == 422
    assert (DUE, "invalid_type") in {
        (e["path"], e["code"]) for e in response.json()["detail"]["errors"]
    }


def test_rerun_keeps_previous_values_read_only_until_it_finishes(
    as_user: Any, world: World, sent: Sent, sessions: sessionmaker[Session]
) -> None:
    client = as_user(world.users["reviewer"])
    client.put(url(world), json=body(world, 0, **{NAME: "Edited"}))
    started = client.post(url(world, "/rerun"), json={})
    assert started.status_code == 202
    data = started.json()
    assert data["rerun"]["status"] == "queued" and data["can_edit"] is False
    assert next(f for f in data["fields"] if f["id"] == NAME)["value"] == "Edited"
    assert len(sent.ids) == 1
    again = client.post(url(world, "/rerun"), json={})
    assert (again.status_code, again.json()["detail"]["code"]) == (409, "rerun_in_progress")
    with sessions() as session, session.begin():
        queued = session.get(ExtractionRun, sent.ids[0])
        assert queued is not None
        assert queued.requested_by_id == world.users["reviewer"]
        queued.status = "failed"
        queued.error_code = "ocr_failed"
        queued.error_message = "The scan could not be read."
        actions = session.scalars(select(AuditEvent.action)).all()
        assert "extraction_run.requested" in actions
    failed = client.get(url(world)).json()
    assert failed["rerun"]["error"] == {
        "code": "ocr_failed",
        "message": "The scan could not be read.",
    }
    assert failed["can_edit"] is True and failed["run"]["id"] == str(world.run)
    # Retry is another re-run.
    assert client.post(url(world, "/rerun"), json={}).status_code == 202


def test_rerun_uses_the_latest_schema_version(
    as_user: Any, world: World, sent: Sent, sessions: sessionmaker[Session]
) -> None:
    with sessions() as session, session.begin():
        newer = ExtractionSchemaVersion(
            workspace_id=world.project,
            schema_id=world.schema,
            version_number=2,
            definition={"format_version": 1, "fields": FIELDS[:1]},
        )
        session.add(newer)
        session.flush()
        newer_id = newer.id
    as_user(world.users["admin"]).post(url(world, "/rerun"), json={})
    with sessions() as session:
        run = session.get(ExtractionRun, sent.ids[0])
        assert run is not None and run.schema_version_id == newer_id


def test_file_url_for_the_current_version(as_user: Any, world: World) -> None:
    response = as_user(world.users["viewer"]).get(url(world, "/file"))
    assert response.status_code == 200
    assert response.json()["url"].startswith("https://storage.test/")


def test_document_without_a_finished_run(
    as_user: Any, world: World, sessions: sessionmaker[Session]
) -> None:
    with sessions() as session, session.begin():
        doc = Document(workspace_id=world.project, title="Fresh")
        session.add(doc)
        session.flush()
        version = DocumentVersion(
            workspace_id=world.project,
            document_id=doc.id,
            version_number=1,
            object_key=f"k/{uuid.uuid4()}",
            original_filename="f.pdf",
            content_type="application/pdf",
            size_bytes=1,
            sha256="b" * 64,
            status="ready",
        )
        session.add(version)
        session.flush()
        add_run(session, world.project, version.id, world.schema_version, "processing", T0)
        doc_id = doc.id
    client = as_user(world.users["reviewer"])
    data = client.get(f"/api/projects/{world.project}/documents/{doc_id}/review").json()
    assert data["run"] is None and data["rerun"]["status"] == "processing" and data["fields"] == []
    listing = client.get(f"/api/projects/{world.project}/documents").json()["items"]
    flags = {i["title"]: i["review_available"] for i in listing}
    assert flags == {"Invoice 7": True, "Fresh": False}


def add_document(
    sessions: sessionmaker[Session], world: World, title: str, status: str = "ready"
) -> uuid.UUID:
    with sessions() as session, session.begin():
        doc = Document(workspace_id=world.project, title=title)
        session.add(doc)
        session.flush()
        session.add(
            DocumentVersion(
                workspace_id=world.project,
                document_id=doc.id,
                version_number=1,
                object_key=f"k/{uuid.uuid4()}",
                original_filename=f"{title}.pdf",
                content_type="application/pdf",
                size_bytes=1,
                sha256="c" * 64 if status == "ready" else None,
                status=status,
            )
        )
        return doc.id


def test_never_extracted_document_shows_the_file_and_can_be_started(
    as_user: Any, world: World, sent: Sent, sessions: sessionmaker[Session]
) -> None:
    doc_id = add_document(sessions, world, "Fresh")
    base = f"/api/projects/{world.project}/documents/{doc_id}/review"
    client = as_user(world.users["reviewer"])
    data = client.get(base).json()
    assert data["file_name"] == "Fresh.pdf"
    assert data["run"] is None and data["rerun"] is None and data["fields"] == []
    assert data["can_edit"] is True
    assert client.get(f"{base}/file").status_code == 200
    assert as_user(world.users["viewer"]).get(base).json()["can_edit"] is False

    # The first extraction must name a schema.
    missing = client.post(f"{base}/rerun", json={})
    assert (missing.status_code, missing.json()["detail"]["code"]) == (422, "schema_required")
    started = client.post(f"{base}/rerun", json={"schema_id": str(world.schema)})
    assert started.status_code == 202
    assert started.json()["rerun"]["status"] == "queued" and started.json()["run"] is None
    with sessions() as session:
        run = session.get(ExtractionRun, sent.ids[0])
        assert run is not None and run.schema_version_id == world.schema_version


def test_first_extraction_failure_can_be_retried(
    as_user: Any, world: World, sessions: sessionmaker[Session]
) -> None:
    doc_id = add_document(sessions, world, "Broken")
    with sessions() as session, session.begin():
        version_id = session.scalar(
            select(DocumentVersion.id).where(DocumentVersion.document_id == doc_id)
        )
        assert version_id is not None
        add_run(session, world.project, version_id, world.schema_version, "failed", T0)
    data = (
        as_user(world.users["reviewer"])
        .get(f"/api/projects/{world.project}/documents/{doc_id}/review")
        .json()
    )
    assert data["run"] is None and data["rerun"]["status"] == "failed"
    assert data["can_edit"] is True


def test_document_without_a_checked_file_has_no_review(
    as_user: Any, world: World, sessions: sessionmaker[Session]
) -> None:
    doc_id = add_document(sessions, world, "Pending", status="pending_upload")
    base = f"/api/projects/{world.project}/documents/{doc_id}/review"
    client = as_user(world.users["reviewer"])
    assert client.get(base).status_code == 404
    assert client.get(f"{base}/file").status_code == 404
