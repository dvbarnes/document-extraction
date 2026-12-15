"""Secure PDF upload: validation, scanning, authorization and failure handling.

Uses real PostgreSQL, an in-memory object store and mocked scanner outcomes.
Fixtures are tiny PDFs built in memory; the "infected" case is a mocked scanner
verdict, not real malware.
"""

import hashlib
import io
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from sqlalchemy import Engine, select, text, update
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings, get_settings
from app.db import get_session
from app.jobs import service as jobs_service
from app.main import create_app
from app.models import (
    AuditEvent,
    DocumentVersion,
    ExtractionSchema,
    ExtractionSchemaVersion,
    User,
    Workspace,
    WorkspaceMembership,
)
from app.storage import ObjectNotFoundError, StorageError
from app.uploads import service
from app.uploads.api import get_scanner, get_storage
from app.uploads.scanner import ScannerUnavailableError, ScanResult, parse_clamd_reply
from app.uploads.validation import RejectionCode, check_pdf

pytestmark = pytest.mark.db


def make_pdf(*, encrypt_with: str | None = None) -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=100, height=100)
    if encrypt_with:
        writer.encrypt(encrypt_with)
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


VALID_PDF = make_pdf()
ENCRYPTED_PDF = make_pdf(encrypt_with="secret")


@dataclass
class MemoryStorage:
    objects: dict[str, bytes] = field(default_factory=dict)
    fail: set[str] = field(default_factory=set)  # operation names that raise StorageError
    deleted: list[str] = field(default_factory=list)

    def _check(self, op: str) -> None:
        if op in self.fail:
            raise StorageError(op)

    def presign_upload(
        self, key: str, *, size_bytes: int, content_type: str, expires_in: int
    ) -> str:
        self._check("presign_upload")
        return f"https://storage.test/{key}?size={size_bytes}&ct={content_type}"

    def presign_download(self, key: str, *, filename: str, expires_in: int) -> str:
        self._check("presign_download")
        return f"https://storage.test/{key}?download"

    def size(self, key: str) -> int:
        self._check("size")
        if key not in self.objects:
            raise ObjectNotFoundError(key)
        return len(self.objects[key])

    def read(self, key: str, *, max_bytes: int) -> bytes:
        self._check("read")
        if key not in self.objects:
            raise ObjectNotFoundError(key)
        return self.objects[key][: max_bytes + 1]

    def delete(self, key: str) -> None:
        self._check("delete")
        self.deleted.append(key)
        self.objects.pop(key, None)


class FakeScanner:
    def __init__(self) -> None:
        self.result: ScanResult | Exception = ScanResult(clean=True)
        self.calls = 0

    def scan(self, data: bytes) -> ScanResult:
        self.calls += 1
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


@dataclass
class World:
    workspace_id: uuid.UUID
    other_workspace_id: uuid.UUID
    uploader: uuid.UUID
    viewer: uuid.UUID
    outsider: uuid.UUID  # member of the other workspace only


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
        users = [User(email=f"{n}@example.com", display_name=n) for n in ("up", "view", "out")]
        session.add_all([ws, other, *users])
        session.flush()
        session.add_all(
            [
                WorkspaceMembership(workspace_id=ws.id, user_id=users[0].id, role="reviewer"),
                WorkspaceMembership(workspace_id=ws.id, user_id=users[1].id, role="viewer"),
                WorkspaceMembership(workspace_id=other.id, user_id=users[2].id, role="owner"),
            ]
        )
        return World(ws.id, other.id, users[0].id, users[1].id, users[2].id)


@pytest.fixture
def settings() -> Settings:
    return get_settings().model_copy(update={"upload_max_bytes": 100_000})


@pytest.fixture
def storage() -> MemoryStorage:
    return MemoryStorage()


@pytest.fixture
def scanner() -> FakeScanner:
    return FakeScanner()


@pytest.fixture
def client(
    sessions: sessionmaker[Session],
    settings: Settings,
    storage: MemoryStorage,
    scanner: FakeScanner,
) -> Iterator[TestClient]:
    app = create_app()

    def session_dep() -> Iterator[Session]:
        with sessions() as session:
            yield session

    app.dependency_overrides[get_session] = session_dep
    app.dependency_overrides[get_settings] = lambda: settings
    app.dependency_overrides[get_storage] = lambda: storage
    app.dependency_overrides[get_scanner] = lambda: scanner
    yield TestClient(app)


def initiate(
    client: TestClient,
    world: World,
    *,
    filename: str = "invoice.pdf",
    size: int | None = None,
    content: bytes = VALID_PDF,
    content_type: str = "application/pdf",
    user: uuid.UUID | None = None,
    workspace: uuid.UUID | None = None,
    document_id: uuid.UUID | None = None,
) -> tuple[int, dict[str, Any]]:
    response = client.post(
        "/api/document-versions",
        json={
            "workspace_id": str(workspace or world.workspace_id),
            "user_id": str(user or world.uploader),
            "filename": filename,
            "size_bytes": len(content) if size is None else size,
            "content_type": content_type,
            "document_id": str(document_id) if document_id else None,
        },
    )
    return response.status_code, response.json()


def upload_and_complete(
    client: TestClient,
    world: World,
    storage: MemoryStorage,
    content: bytes,
    *,
    filename: str = "invoice.pdf",
    stored: bytes | None = None,
) -> tuple[uuid.UUID, int, dict[str, Any]]:
    status, body = initiate(client, world, filename=filename, content=content)
    assert status == 201, body
    version_id = uuid.UUID(str(body["version_id"]))
    key = f"workspaces/{world.workspace_id}/documents/{body['document_id']}/{version_id}.pdf"
    storage.objects[key] = content if stored is None else stored
    response = complete(client, world, version_id)
    return version_id, response.status_code, response.json()


def complete(
    client: TestClient, world: World, version_id: uuid.UUID, user: uuid.UUID | None = None
) -> httpx2.Response:
    return client.post(
        f"/api/document-versions/{version_id}/complete",
        json={"workspace_id": str(world.workspace_id), "user_id": str(user or world.uploader)},
    )


def version_row(sessions: sessionmaker[Session], version_id: uuid.UUID) -> DocumentVersion:
    with sessions() as session:
        return session.scalars(
            select(DocumentVersion).where(DocumentVersion.id == version_id)
        ).one()


# --- Happy path -----------------------------------------------------------------


def test_valid_pdf_becomes_ready_with_recorded_metadata(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    version_id, status, body = upload_and_complete(client, world, storage, VALID_PDF)
    assert status == 200
    assert body["status"] == "ready"
    row = version_row(sessions, version_id)
    assert row.sha256 == hashlib.sha256(VALID_PDF).hexdigest()
    assert row.size_bytes == len(VALID_PDF)
    assert row.original_filename == "invoice.pdf"
    assert row.version_number == 1
    assert row.workspace_id == world.workspace_id
    assert row.object_key == (
        f"workspaces/{world.workspace_id}/documents/{row.document_id}/{version_id}.pdf"
    )
    with sessions() as session:
        actions = set(session.scalars(select(AuditEvent.action)))
    assert {"document_version.upload_initiated", "document_version.ready"} <= actions


def test_object_key_ignores_hostile_filename(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    version_id, status, _ = upload_and_complete(
        client, world, storage, VALID_PDF, filename="../../etc/passwd\x00.pdf"
    )
    assert status == 200
    row = version_row(sessions, version_id)
    assert ".." not in row.object_key and "passwd" not in row.object_key
    assert "/" not in row.original_filename and "\x00" not in row.original_filename


def test_new_version_of_existing_document_increments_version_number(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    first, _, _ = upload_and_complete(client, world, storage, VALID_PDF)
    document_id = version_row(sessions, first).document_id
    status, body = initiate(client, world, document_id=document_id)
    assert status == 201
    assert body["version_number"] == 2
    assert body["document_id"] == str(document_id)


def test_completion_is_idempotent_and_does_not_rescan(
    client: TestClient, world: World, storage: MemoryStorage, scanner: FakeScanner
) -> None:
    version_id, _, _ = upload_and_complete(client, world, storage, VALID_PDF)
    again = complete(client, world, version_id)
    assert again.status_code == 200
    assert scanner.calls == 1


# --- Invalid input --------------------------------------------------------------


def test_spoofed_extension_is_rejected_by_content(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    html = b"<html><script>alert(1)</script></html>"
    version_id, status, body = upload_and_complete(
        client, world, storage, html, filename="totally-a.pdf"
    )
    assert status == 422
    assert body["detail"]["code"] == "not_a_pdf"
    row = version_row(sessions, version_id)
    assert row.status == "rejected" and row.rejection_code == "not_a_pdf"
    assert row.object_key not in storage.objects  # rejected bytes are deleted


def test_non_pdf_content_type_is_refused_at_initiation(client: TestClient, world: World) -> None:
    status, body = initiate(client, world, content_type="text/html")
    assert status == 415
    assert body["detail"]["code"] == "unsupported_media_type"


def test_pdf_header_with_garbage_body_is_malformed(
    client: TestClient, world: World, storage: MemoryStorage
) -> None:
    _, status, body = upload_and_complete(client, world, storage, b"%PDF-1.7\nnot really a pdf")
    assert status == 422
    assert body["detail"]["code"] == "malformed_pdf"


def test_truncated_pdf_is_malformed(
    client: TestClient, world: World, storage: MemoryStorage
) -> None:
    _, status, body = upload_and_complete(client, world, storage, VALID_PDF[: len(VALID_PDF) // 2])
    assert status == 422
    assert body["detail"]["code"] == "malformed_pdf"


def test_encrypted_pdf_is_rejected_explicitly_and_never_ready(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    version_id, status, body = upload_and_complete(client, world, storage, ENCRYPTED_PDF)
    assert status == 422
    assert body["detail"]["code"] == "encrypted_pdf_unsupported"
    assert "Password" in body["detail"]["message"]
    assert version_row(sessions, version_id).status == "rejected"


def test_empty_file_is_refused_at_initiation(client: TestClient, world: World) -> None:
    status, body = initiate(client, world, size=0, content=b"")
    assert status == 400
    assert body["detail"]["code"] == "empty_file"


# --- Size limits ----------------------------------------------------------------


def test_declared_size_over_limit_is_refused_before_a_url_is_issued(
    client: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    status, body = initiate(client, world, size=100_001)
    assert status == 413
    assert body["detail"]["code"] == "file_too_large"
    with sessions() as session:
        assert session.scalar(select(DocumentVersion.id)) is None


def test_stored_object_over_limit_is_rejected_despite_small_declaration(
    client: TestClient, world: World, storage: MemoryStorage
) -> None:
    _, status, body = upload_and_complete(
        client, world, storage, VALID_PDF, stored=VALID_PDF + b"\0" * 100_001
    )
    assert status == 422
    assert body["detail"]["code"] == "file_too_large"


def test_stored_size_differing_from_declared_is_rejected(
    client: TestClient, world: World, storage: MemoryStorage
) -> None:
    _, status, body = upload_and_complete(
        client, world, storage, VALID_PDF, stored=VALID_PDF + b"\n%trailing"
    )
    assert status == 422
    assert body["detail"]["code"] == "size_mismatch"


def test_limit_is_configurable() -> None:
    with pytest.raises(ValueError):
        Settings(upload_max_bytes=10)


# --- Scanning -------------------------------------------------------------------


def test_infected_file_is_rejected_and_deleted(
    client: TestClient,
    world: World,
    storage: MemoryStorage,
    scanner: FakeScanner,
    sessions: sessionmaker[Session],
) -> None:
    scanner.result = ScanResult(clean=False, signature="Eicar-Test-Signature")
    version_id, status, body = upload_and_complete(client, world, storage, VALID_PDF)
    assert status == 422
    assert body["detail"]["code"] == "malware_detected"
    assert "Eicar" not in str(body)  # signature names are not shown to users
    row = version_row(sessions, version_id)
    assert row.status == "rejected"
    assert row.sha256 is None
    assert row.object_key not in storage.objects


def test_scanner_outage_is_not_a_clean_result(
    client: TestClient,
    world: World,
    storage: MemoryStorage,
    scanner: FakeScanner,
    sessions: sessionmaker[Session],
) -> None:
    scanner.result = ScannerUnavailableError("down")
    version_id, status, body = upload_and_complete(client, world, storage, VALID_PDF)
    assert status == 503
    assert body["detail"]["code"] == "scanner_unavailable"
    assert version_row(sessions, version_id).status == "pending_upload"
    # Retry after the scanner recovers.
    scanner.result = ScanResult(clean=True)
    assert complete(client, world, version_id).status_code == 200
    assert version_row(sessions, version_id).status == "ready"


def test_clamd_reply_parsing() -> None:
    assert parse_clamd_reply(b"stream: OK\0").clean
    infected = parse_clamd_reply(b"stream: Eicar-Test-Signature FOUND\0")
    assert not infected.clean and infected.signature == "Eicar-Test-Signature"
    with pytest.raises(ScannerUnavailableError):
        parse_clamd_reply(b"INSTREAM size limit exceeded. ERROR\0")
    with pytest.raises(ScannerUnavailableError):
        parse_clamd_reply(b"")


def test_scanning_cannot_be_disabled_in_production() -> None:
    with pytest.raises(ValueError, match="scanner_backend"):
        get_settings().model_copy().__class__(
            **{
                **get_settings().model_dump(),
                "environment": "production",
                "scanner_backend": "disabled",
            }
        )


def test_check_pdf_accepts_valid_pdf() -> None:
    assert check_pdf(VALID_PDF) is None
    assert check_pdf(b"") is RejectionCode.EMPTY_FILE


# --- Authorization --------------------------------------------------------------


def test_viewer_and_outsider_cannot_initiate(client: TestClient, world: World) -> None:
    assert initiate(client, world, user=world.viewer)[0] == 403
    assert initiate(client, world, user=world.outsider)[0] == 403


def test_unauthorized_user_cannot_complete(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    _, body = initiate(client, world)
    version_id = uuid.UUID(str(body["version_id"]))
    storage.objects[version_row(sessions, version_id).object_key] = VALID_PDF
    assert complete(client, world, version_id, user=world.outsider).status_code == 403
    assert complete(client, world, version_id, user=world.viewer).status_code == 403
    assert version_row(sessions, version_id).status == "pending_upload"


def test_completion_through_another_workspace_finds_nothing(
    client: TestClient, world: World
) -> None:
    _, body = initiate(client, world)
    response = client.post(
        f"/api/document-versions/{body['version_id']}/complete",
        json={"workspace_id": str(world.other_workspace_id), "user_id": str(world.outsider)},
    )
    assert response.status_code == 404


def test_download_requires_membership_and_a_ready_version(
    client: TestClient, world: World, storage: MemoryStorage
) -> None:
    version_id, _, _ = upload_and_complete(client, world, storage, VALID_PDF)

    def get(user: uuid.UUID, workspace: uuid.UUID | None = None) -> httpx2.Response:
        return client.get(
            f"/api/document-versions/{version_id}/download",
            params={"workspace_id": str(workspace or world.workspace_id), "user_id": str(user)},
        )

    assert get(world.viewer).status_code == 200
    assert get(world.outsider).status_code == 403
    assert get(world.outsider, world.other_workspace_id).status_code == 404


def test_pending_and_rejected_versions_cannot_be_downloaded(
    client: TestClient, world: World, storage: MemoryStorage
) -> None:
    _, body = initiate(client, world)
    rejected, _, _ = upload_and_complete(client, world, storage, ENCRYPTED_PDF)
    for version_id in (body["version_id"], rejected):
        response = client.get(
            f"/api/document-versions/{version_id}/download",
            params={"workspace_id": str(world.workspace_id), "user_id": str(world.uploader)},
        )
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "not_ready"


# --- Storage and database failure -----------------------------------------------


def test_presign_failure_leaves_no_pending_version(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    storage.fail.add("presign_upload")
    status, body = initiate(client, world)
    assert status == 503
    assert body["detail"]["code"] == "storage_unavailable"
    with sessions() as session:
        assert session.scalar(select(DocumentVersion.id)) is None


def test_completion_without_upload_is_not_ingestion(
    client: TestClient, world: World, sessions: sessionmaker[Session]
) -> None:
    _, body = initiate(client, world)
    version_id = uuid.UUID(str(body["version_id"]))
    response = complete(client, world, version_id)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "file_missing"
    assert version_row(sessions, version_id).status == "pending_upload"


@pytest.mark.parametrize("operation", ["size", "read"])
def test_storage_outage_during_completion_stays_pending_and_is_retryable(
    client: TestClient,
    world: World,
    storage: MemoryStorage,
    sessions: sessionmaker[Session],
    operation: str,
) -> None:
    storage.fail.add(operation)
    version_id, status, body = upload_and_complete(client, world, storage, VALID_PDF)
    assert status == 503
    assert body["detail"]["code"] == "storage_unavailable"
    assert version_row(sessions, version_id).status == "pending_upload"
    storage.fail.clear()
    assert complete(client, world, version_id).status_code == 200


def test_failed_cleanup_still_reports_rejection(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    storage.fail.add("delete")
    version_id, status, _ = upload_and_complete(client, world, storage, ENCRYPTED_PDF)
    assert status == 422
    assert version_row(sessions, version_id).status == "rejected"


def test_database_failure_when_releasing_leaves_version_pending(
    client: TestClient,
    world: World,
    storage: MemoryStorage,
    sessions: sessionmaker[Session],
    settings: Settings,
    scanner: FakeScanner,
) -> None:
    _, body = initiate(client, world)
    version_id = uuid.UUID(str(body["version_id"]))
    storage.objects[version_row(sessions, version_id).object_key] = VALID_PDF

    class FailingScanner:
        def scan(self, data: bytes) -> ScanResult:
            # Break the table so the release UPDATE fails.
            with sessions() as other, other.begin():
                other.execute(
                    text(
                        "ALTER TABLE document_versions ADD CONSTRAINT tmp_block "
                        "CHECK (status <> 'ready') NOT VALID"
                    )
                )
            return ScanResult(clean=True)

    with sessions() as session:
        try:
            with pytest.raises(Exception):  # noqa: B017, PT011
                service.complete_upload(
                    session,
                    storage,
                    FailingScanner(),
                    settings,
                    workspace_id=world.workspace_id,
                    user_id=world.uploader,
                    version_id=version_id,
                )
        finally:
            with sessions() as other, other.begin():
                other.execute(text("ALTER TABLE document_versions DROP CONSTRAINT tmp_block"))
    assert version_row(sessions, version_id).status == "pending_upload"
    assert complete(client, world, version_id).status_code == 200


# --- Expiry and processing gate -------------------------------------------------


def test_expired_upload_cannot_be_completed_and_is_cleaned_up(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    _, body = initiate(client, world)
    version_id = uuid.UUID(str(body["version_id"]))
    row = version_row(sessions, version_id)
    storage.objects[row.object_key] = VALID_PDF
    with sessions() as session, session.begin():
        session.execute(
            update(DocumentVersion)
            .where(DocumentVersion.id == version_id)
            .values(upload_expires_at=datetime.now(UTC) - timedelta(minutes=1))
        )
    assert complete(client, world, version_id).status_code == 410
    with sessions() as session:
        assert service.expire_stale_uploads(session, storage) == 1
    assert version_row(sessions, version_id).status == "expired"
    assert row.object_key not in storage.objects


def test_only_ready_versions_can_start_extraction_runs(
    client: TestClient, world: World, storage: MemoryStorage, sessions: sessionmaker[Session]
) -> None:
    pending_id = uuid.UUID(str(initiate(client, world)[1]["version_id"]))
    ready_id, _, _ = upload_and_complete(client, world, storage, VALID_PDF)
    with sessions() as session, session.begin():
        schema = ExtractionSchema(workspace_id=world.workspace_id, name="S")
        session.add(schema)
        session.flush()
        sv = ExtractionSchemaVersion(
            workspace_id=world.workspace_id, schema_id=schema.id, version_number=1, definition={}
        )
        session.add(sv)
        session.flush()
        schema_version_id = sv.id

    def create(version_id: uuid.UUID) -> object:
        with sessions() as session:
            return jobs_service.create_run(
                session,
                workspace_id=world.workspace_id,
                document_version_id=version_id,
                schema_version_id=schema_version_id,
                idempotency_key=None,
            )

    with pytest.raises(jobs_service.ReferenceNotFoundError):
        create(pending_id)
    create(ready_id)
