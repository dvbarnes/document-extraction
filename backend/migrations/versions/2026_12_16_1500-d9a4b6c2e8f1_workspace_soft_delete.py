"""add workspaces.deleted_at (project soft delete)

Revision ID: d9a4b6c2e8f1
Revises: c5d8e1f3a7b9
Create Date: 2026-12-16 15:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "d9a4b6c2e8f1"
down_revision: str | Sequence[str] | None = "c5d8e1f3a7b9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("workspaces", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column("workspaces", "deleted_at")
