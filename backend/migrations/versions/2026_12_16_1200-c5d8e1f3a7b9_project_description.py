"""add workspaces.description (projects)

Revision ID: c5d8e1f3a7b9
Revises: b7e4a2c91d05
Create Date: 2026-12-16 12:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c5d8e1f3a7b9"
down_revision: str | Sequence[str] | None = "b7e4a2c91d05"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("workspaces", sa.Column("description", sa.String(length=1000), nullable=True))


def downgrade() -> None:
    op.drop_column("workspaces", "description")
