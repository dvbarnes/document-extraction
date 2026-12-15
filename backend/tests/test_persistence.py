"""Behavior of the schema against real PostgreSQL: transactions and integrity."""

import hashlib
import uuid
from datetime import datetime
from decimal import Decimal

import pytest
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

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

pytestmark = pytest.mark.db


def make_workspace(session: Session, slug: str) -> Workspace:
    workspace = Workspace(name=slug.title(), slug=slug)
    session.add(workspace)
    session.flush()
    return workspace


def make_document_version(session: Session, workspace: Workspace) -> DocumentVersion:
    document = Document(workspace_id=workspace.id, title="Invoice")
    session.add(document)
    session.flush()
    version = DocumentVersion(
        workspace_id=workspace.id,
        document_id=document.id,
        version_number=1,
        object_key=f"workspaces/{workspace.id}/documents/{document.id}/v1.pdf",
        original_filename="invoice.pdf",
        content_type="application/pdf",
        size_bytes=1024,
        sha256=hashlib.sha256(b"pdf").hexdigest(),
    )
    session.add(version)
    session.flush()
    return version


def make_schema_version(session: Session, workspace: Workspace) -> ExtractionSchemaVersion:
    schema = ExtractionSchema(workspace_id=workspace.id, name=f"Invoices {uuid.uuid4()}")
    session.add(schema)
    session.flush()
    version = ExtractionSchemaVersion(
        workspace_id=workspace.id,
        schema_id=schema.id,
        version_number=1,
        definition={"fields": [{"key": "total", "type": "number"}]},
    )
    session.add(version)
    session.flush()
    return version


def test_full_record_chain_persists(db_session: Session) -> None:
    workspace = make_workspace(db_session, "acme")
    user = User(email="Reviewer@Example.com", display_name="Reviewer")
    db_session.add(user)
    db_session.flush()
    db_session.add(WorkspaceMembership(workspace_id=workspace.id, user_id=user.id, role="reviewer"))
    run = ExtractionRun(
        workspace_id=workspace.id,
        document_version_id=make_document_version(db_session, workspace).id,
        schema_version_id=make_schema_version(db_session, workspace).id,
    )
    db_session.add(run)
    db_session.flush()
    db_session.add_all(
        [
            FieldResult(
                workspace_id=workspace.id,
                run_id=run.id,
                field_key="total",
                value=1250.5,
                confidence=Decimal("0.97"),
                evidence={"page": 1, "text": "Total: 1,250.50"},
            ),
            ReviewRevision(
                workspace_id=workspace.id,
                run_id=run.id,
                revision_number=1,
                status="approved",
                values={"total": 1250.5},
                reviewer_id=user.id,
            ),
            AuditEvent(
                workspace_id=workspace.id,
                actor_user_id=user.id,
                action="review.approved",
                target_type="extraction_run",
                target_id=run.id,
            ),
        ]
    )
    db_session.commit()

    db_session.refresh(run)
    assert run.status == "queued"
    assert isinstance(run.created_at, datetime)
    assert run.created_at.tzinfo is not None
    stored = db_session.scalars(select(FieldResult).where(FieldResult.run_id == run.id)).one()
    assert stored.value == 1250.5


def test_failed_multi_record_write_rolls_back(db_session: Session) -> None:
    """If one write in a transaction fails, none of its writes persist."""
    make_workspace(db_session, "existing")
    db_session.commit()

    with pytest.raises(IntegrityError):
        with db_session.begin_nested():
            workspace = make_workspace(db_session, "new-workspace")
            db_session.add(
                AuditEvent(
                    workspace_id=workspace.id, action="workspace.created", target_type="workspace"
                )
            )
            db_session.flush()
            # Duplicate slug violates a unique constraint.
            make_workspace(db_session, "existing")

    slugs = db_session.scalars(select(Workspace.slug)).all()
    assert slugs == ["existing"]
    assert db_session.scalar(select(func.count()).select_from(AuditEvent)) == 0


def test_child_cannot_reference_parent_in_another_workspace(db_session: Session) -> None:
    first = make_workspace(db_session, "first")
    second = make_workspace(db_session, "second")
    version = make_document_version(db_session, first)
    schema_version = make_schema_version(db_session, second)

    db_session.add(
        ExtractionRun(
            workspace_id=second.id,
            document_version_id=version.id,  # belongs to the first workspace
            schema_version_id=schema_version.id,
        )
    )
    with pytest.raises(IntegrityError, match="fk_extraction_runs_workspace_id_document_version_id"):
        db_session.flush()


def test_user_email_is_unique_ignoring_case(db_session: Session) -> None:
    db_session.add(User(email="person@example.com", display_name="One"))
    db_session.flush()
    db_session.add(User(email="PERSON@example.com", display_name="Two"))
    with pytest.raises(IntegrityError, match="uq_users_email_lower"):
        db_session.flush()


@pytest.mark.parametrize(
    ("field", "value", "constraint"),
    [
        ("version_number", 0, "ck_document_versions_version_number_positive"),
        ("size_bytes", -1, "ck_document_versions_size_bytes_nonnegative"),
        ("sha256", "not-a-hash", "ck_document_versions_sha256_format"),
    ],
)
def test_document_version_checks(
    db_session: Session, field: str, value: object, constraint: str
) -> None:
    version = make_document_version(db_session, make_workspace(db_session, "checks"))
    setattr(version, field, value)
    with pytest.raises(IntegrityError, match=constraint):
        db_session.flush()


def test_run_status_must_be_known(db_session: Session) -> None:
    workspace = make_workspace(db_session, "status")
    db_session.add(
        ExtractionRun(
            workspace_id=workspace.id,
            document_version_id=make_document_version(db_session, workspace).id,
            schema_version_id=make_schema_version(db_session, workspace).id,
            status="exploded",
        )
    )
    with pytest.raises(IntegrityError, match="ck_extraction_runs_status_valid"):
        db_session.flush()
