"""index documents for the project document list

Revision ID: e3b7c1d5a9f2
Revises: d9a4b6c2e8f1
Create Date: 2026-12-16 17:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e3b7c1d5a9f2"
down_revision: str | Sequence[str] | None = "d9a4b6c2e8f1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "ix_documents_workspace_listing",
        "documents",
        ["workspace_id", sa.literal_column("created_at DESC"), sa.literal_column("id DESC")],
    )


def downgrade() -> None:
    op.drop_index("ix_documents_workspace_listing", table_name="documents")
