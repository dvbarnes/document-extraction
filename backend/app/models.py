"""Database models.

Conventions:

* Primary keys are UUIDs. The database generates them with ``gen_random_uuid()``.
* Timestamps are ``timestamptz``. The database sets them with ``now()``.
* Every record except ``users`` belongs to a workspace. A child record points to
  its parent with a composite foreign key ``(workspace_id, parent_id)``, so the
  database itself rejects a reference into another workspace.
* Versioned records (document versions, schema versions, review revisions) are
  append-only rows with a per-parent ``version_number`` that starts at 1.
* Binary artifacts such as PDFs live in private object storage. Rows store only
  the object key.
* Status columns are text with CHECK constraints rather than PostgreSQL ENUM
  types, so adding a value is a simple migration.
"""

import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    MetaData,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_N_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_N_name)s",
    "pk": "pk_%(table_name)s",
}


class Base(DeclarativeBase):
    metadata = MetaData(naming_convention=NAMING_CONVENTION)
    type_annotation_map = {
        datetime: DateTime(timezone=True),
        dict[str, Any]: JSONB,
        uuid.UUID: UUID(as_uuid=True),
    }


def _uuid_pk() -> Mapped[uuid.UUID]:
    return mapped_column(primary_key=True, server_default=text("gen_random_uuid()"))


def _created_at() -> Mapped[datetime]:
    return mapped_column(server_default=func.now())


def _updated_at() -> Mapped[datetime]:
    return mapped_column(server_default=func.now(), onupdate=func.now())


def _workspace_id() -> Mapped[uuid.UUID]:
    return mapped_column(ForeignKey("workspaces.id"), index=True)


def _in_values(column: str, values: tuple[str, ...]) -> str:
    quoted = ", ".join(f"'{v}'" for v in values)
    return f"{column} IN ({quoted})"


# --- Workspaces and users -------------------------------------------------------


class Workspace(Base):
    __tablename__ = "workspaces"

    id: Mapped[uuid.UUID] = _uuid_pk()
    name: Mapped[str] = mapped_column(String(200))
    slug: Mapped[str] = mapped_column(String(100), unique=True)
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()

    __table_args__ = (CheckConstraint("slug ~ '^[a-z0-9][a-z0-9-]*$'", name="slug_format"),)


class User(Base):
    """A person. Users are global and join workspaces through memberships."""

    __tablename__ = "users"

    id: Mapped[uuid.UUID] = _uuid_pk()
    email: Mapped[str] = mapped_column(String(320))
    display_name: Mapped[str] = mapped_column(String(200))
    # Subject identifier from the authentication provider, once one is chosen.
    auth_subject: Mapped[str | None] = mapped_column(String(255), unique=True)
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()

    __table_args__ = (Index("uq_users_email_lower", func.lower(email), unique=True),)


MEMBERSHIP_ROLES = ("owner", "admin", "reviewer", "viewer")


class WorkspaceMembership(Base):
    __tablename__ = "workspace_memberships"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), index=True)
    role: Mapped[str] = mapped_column(String(20))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()

    __table_args__ = (
        UniqueConstraint("workspace_id", "user_id"),
        CheckConstraint(_in_values("role", MEMBERSHIP_ROLES), name="role_valid"),
    )


# --- Documents ------------------------------------------------------------------


class Document(Base):
    __tablename__ = "documents"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    title: Mapped[str] = mapped_column(String(500))
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()

    __table_args__ = (UniqueConstraint("workspace_id", "id"),)


# Upload lifecycle of a document version. Only ``ready`` versions may be processed.
#   pending_upload -> ready      all checks passed
#   pending_upload -> rejected   invalid, oversized, encrypted or infected file
#   pending_upload -> expired    never completed; cleaned up by the sweep
VERSION_STATUSES = ("pending_upload", "ready", "rejected", "expired")


class DocumentVersion(Base):
    """One uploaded file for a document. The bytes live in object storage."""

    __tablename__ = "document_versions"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    document_id: Mapped[uuid.UUID] = mapped_column(index=True)
    version_number: Mapped[int] = mapped_column(Integer)
    object_key: Mapped[str] = mapped_column(String(1024), unique=True)
    original_filename: Mapped[str] = mapped_column(String(500))
    content_type: Mapped[str] = mapped_column(String(255))
    # Declared by the client at initiation, replaced by the measured size on completion.
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    # Null until the upload is completed and the bytes have been hashed.
    sha256: Mapped[str | None] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(20), server_default="pending_upload")
    # Safe, user-facing reason when ``status`` is ``rejected``.
    rejection_code: Mapped[str | None] = mapped_column(String(50))
    upload_expires_at: Mapped[datetime | None]
    uploaded_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created_at()

    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "document_id"], ["documents.workspace_id", "documents.id"]
        ),
        UniqueConstraint("workspace_id", "id"),
        UniqueConstraint("document_id", "version_number"),
        CheckConstraint("version_number >= 1", name="version_number_positive"),
        CheckConstraint("size_bytes >= 0", name="size_bytes_nonnegative"),
        CheckConstraint("sha256 ~ '^[0-9a-f]{64}$'", name="sha256_format"),
        CheckConstraint(_in_values("status", VERSION_STATUSES), name="status_valid"),
        CheckConstraint("status <> 'ready' OR sha256 IS NOT NULL", name="ready_has_sha256"),
    )


# --- Extraction schemas ---------------------------------------------------------


class ExtractionSchema(Base):
    __tablename__ = "extraction_schemas"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    name: Mapped[str] = mapped_column(String(200))
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()

    __table_args__ = (
        UniqueConstraint("workspace_id", "id"),
        UniqueConstraint("workspace_id", "name"),
    )


class ExtractionSchemaVersion(Base):
    """An immutable snapshot of a schema's field definitions."""

    __tablename__ = "extraction_schema_versions"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    schema_id: Mapped[uuid.UUID] = mapped_column(index=True)
    version_number: Mapped[int] = mapped_column(Integer)
    definition: Mapped[dict[str, Any]]
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created_at()

    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "schema_id"],
            ["extraction_schemas.workspace_id", "extraction_schemas.id"],
        ),
        UniqueConstraint("workspace_id", "id"),
        UniqueConstraint("schema_id", "version_number"),
        CheckConstraint("version_number >= 1", name="version_number_positive"),
    )


# --- Extraction runs and results ------------------------------------------------

# Run states. PostgreSQL is the source of truth; see app/jobs/states.py for the
# allowed transitions.
RUN_STATUSES = ("queued", "processing", "ready_for_review", "failed", "canceled")
STAGE_STATUSES = ("pending", "processing", "completed", "failed")


class ExtractionRun(Base):
    """One extraction of a document version against a schema version."""

    __tablename__ = "extraction_runs"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    document_version_id: Mapped[uuid.UUID] = mapped_column(index=True)
    schema_version_id: Mapped[uuid.UUID] = mapped_column(index=True)
    status: Mapped[str] = mapped_column(String(20), server_default="queued")
    # Safe, user-facing failure details. Never raw exception text.
    error_code: Mapped[str | None] = mapped_column(String(50))
    error_message: Mapped[str | None] = mapped_column(Text)
    # Client-supplied key that makes run creation idempotent within a workspace.
    idempotency_key: Mapped[str | None] = mapped_column(String(200))
    current_stage: Mapped[str | None] = mapped_column(String(30))
    # Incremented on every worker claim. A worker that lost its claim (crash
    # recovery handed the run to someone else) can no longer write.
    claim_generation: Mapped[int] = mapped_column(Integer, server_default=text("0"))
    lease_expires_at: Mapped[datetime | None]
    # Do not process before this time (retry backoff).
    next_attempt_at: Mapped[datetime | None]
    # When a task was last sent to the queue. Null means "needs sending".
    dispatched_at: Mapped[datetime | None]
    requested_by_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    # The failed run this one retries. Unique, so a failed run is retried at most
    # once and duplicate retry requests cannot start duplicate work.
    retry_of_run_id: Mapped[uuid.UUID | None] = mapped_column(unique=True)
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()
    started_at: Mapped[datetime | None]
    completed_at: Mapped[datetime | None]

    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "retry_of_run_id"],
            ["extraction_runs.workspace_id", "extraction_runs.id"],
        ),
        ForeignKeyConstraint(
            ["workspace_id", "document_version_id"],
            ["document_versions.workspace_id", "document_versions.id"],
        ),
        ForeignKeyConstraint(
            ["workspace_id", "schema_version_id"],
            ["extraction_schema_versions.workspace_id", "extraction_schema_versions.id"],
        ),
        UniqueConstraint("workspace_id", "id"),
        UniqueConstraint("workspace_id", "idempotency_key"),
        CheckConstraint(_in_values("status", RUN_STATUSES), name="status_valid"),
        CheckConstraint("claim_generation >= 0", name="claim_generation_nonnegative"),
        Index("ix_extraction_runs_status_dispatch", "status", "dispatched_at"),
        # Serves the queue listing: newest first within a workspace, id breaks ties.
        Index(
            "ix_extraction_runs_workspace_listing",
            "workspace_id",
            text("created_at DESC"),
            text("id DESC"),
        ),
    )


class RunStage(Base):
    """Progress of one pipeline stage (parsing, extraction, validation) of a run."""

    __tablename__ = "run_stages"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    run_id: Mapped[uuid.UUID] = mapped_column(index=True)
    name: Mapped[str] = mapped_column(String(30))
    position: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20), server_default="pending")
    # Times this stage was started. Doubles as the fencing token for completion.
    attempts: Mapped[int] = mapped_column(Integer, server_default=text("0"))
    # Small JSON handed to later stages, e.g. object keys of parsed artifacts.
    output: Mapped[dict[str, Any] | None]
    error_code: Mapped[str | None] = mapped_column(String(50))
    error_message: Mapped[str | None] = mapped_column(Text)
    started_at: Mapped[datetime | None]
    completed_at: Mapped[datetime | None]
    created_at: Mapped[datetime] = _created_at()
    updated_at: Mapped[datetime] = _updated_at()

    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "run_id"], ["extraction_runs.workspace_id", "extraction_runs.id"]
        ),
        UniqueConstraint("run_id", "name"),
        UniqueConstraint("run_id", "position"),
        CheckConstraint(_in_values("status", STAGE_STATUSES), name="status_valid"),
        CheckConstraint("attempts >= 0", name="attempts_nonnegative"),
    )


class FieldResult(Base):
    """The value the extractor produced for one schema field in one run."""

    __tablename__ = "field_results"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    run_id: Mapped[uuid.UUID] = mapped_column(index=True)
    field_key: Mapped[str] = mapped_column(String(200))
    # JSON so a field can hold a string, number, date string, list or object.
    value: Mapped[Any] = mapped_column(JSONB, nullable=True)
    confidence: Mapped[Decimal | None] = mapped_column(Numeric(5, 4))
    # Source evidence, e.g. page numbers, text spans and bounding boxes.
    evidence: Mapped[dict[str, Any] | None]
    created_at: Mapped[datetime] = _created_at()

    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "run_id"], ["extraction_runs.workspace_id", "extraction_runs.id"]
        ),
        UniqueConstraint("run_id", "field_key"),
        CheckConstraint("confidence >= 0 AND confidence <= 1", name="confidence_range"),
    )


# --- Review -------------------------------------------------------------------

REVIEW_STATUSES = ("draft", "approved")


class ReviewRevision(Base):
    """An append-only snapshot of a reviewer's corrected values for a run."""

    __tablename__ = "review_revisions"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = _workspace_id()
    run_id: Mapped[uuid.UUID] = mapped_column(index=True)
    revision_number: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20))
    values: Mapped[dict[str, Any]]
    reviewer_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created_at()

    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "run_id"], ["extraction_runs.workspace_id", "extraction_runs.id"]
        ),
        UniqueConstraint("run_id", "revision_number"),
        CheckConstraint("revision_number >= 1", name="revision_number_positive"),
        CheckConstraint(_in_values("status", REVIEW_STATUSES), name="status_valid"),
    )


# --- Audit ----------------------------------------------------------------------


class AuditEvent(Base):
    """An append-only record of who did what to which record."""

    __tablename__ = "audit_events"

    id: Mapped[uuid.UUID] = _uuid_pk()
    workspace_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("workspaces.id"))
    # Null for actions taken by the system rather than a person.
    actor_user_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    action: Mapped[str] = mapped_column(String(100))
    target_type: Mapped[str] = mapped_column(String(100))
    target_id: Mapped[uuid.UUID | None]
    details: Mapped[dict[str, Any]] = mapped_column(server_default=text("'{}'::jsonb"))
    occurred_at: Mapped[datetime] = _created_at()

    __table_args__ = (
        Index("ix_audit_events_workspace_occurred", "workspace_id", "occurred_at"),
        Index("ix_audit_events_target", "target_type", "target_id"),
    )
