"""upload lifecycle for document versions

Adds status, rejection_code and upload_expires_at to document_versions and makes
sha256 nullable until the upload has been checked. Existing rows were uploaded
before checks existed and become ``ready``; new rows start as ``pending_upload``.

Revision ID: b7e4a2c91d05
Revises: a3c1d7e95b42
Create Date: 2026-12-16 09:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "b7e4a2c91d05"
down_revision: str | Sequence[str] | None = "a3c1d7e95b42"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

STATUSES = "status IN ('pending_upload', 'ready', 'rejected', 'expired')"


def upgrade() -> None:
    op.add_column(
        "document_versions",
        sa.Column("status", sa.String(length=20), server_default="ready", nullable=False),
    )
    op.alter_column("document_versions", "status", server_default="pending_upload")
    op.add_column(
        "document_versions", sa.Column("rejection_code", sa.String(length=50), nullable=True)
    )
    op.add_column(
        "document_versions",
        sa.Column("upload_expires_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.alter_column(
        "document_versions", "sha256", existing_type=sa.String(length=64), nullable=True
    )
    op.create_check_constraint(
        op.f("ck_document_versions_status_valid"), "document_versions", STATUSES
    )
    op.create_check_constraint(
        op.f("ck_document_versions_ready_has_sha256"),
        "document_versions",
        "status <> 'ready' OR sha256 IS NOT NULL",
    )


def downgrade() -> None:
    op.drop_constraint(
        op.f("ck_document_versions_ready_has_sha256"), "document_versions", type_="check"
    )
    op.drop_constraint(
        op.f("ck_document_versions_status_valid"), "document_versions", type_="check"
    )
    # Versions that never got a checksum cannot exist in the old schema.
    op.execute(
        "DELETE FROM document_versions WHERE sha256 IS NULL AND NOT EXISTS "
        "(SELECT 1 FROM extraction_runs r WHERE r.document_version_id = document_versions.id)"
    )
    op.alter_column(
        "document_versions", "sha256", existing_type=sa.String(length=64), nullable=False
    )
    op.drop_column("document_versions", "upload_expires_at")
    op.drop_column("document_versions", "rejection_code")
    op.drop_column("document_versions", "status")
