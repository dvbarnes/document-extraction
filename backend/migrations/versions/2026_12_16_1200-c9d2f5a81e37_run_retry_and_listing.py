"""run retry provenance and queue listing index

Adds ``retry_of_run_id`` to extraction_runs. A retry is a new run that points at
the failed run it replaces, so the failed run's history is never rewritten. The
unique constraint allows one retry per failed run. Also adds the index that serves
the paginated queue listing.

Revision ID: c9d2f5a81e37
Revises: b7e4a2c91d05
Create Date: 2026-12-16 12:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c9d2f5a81e37"
down_revision: str | Sequence[str] | None = "b7e4a2c91d05"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("extraction_runs", sa.Column("retry_of_run_id", sa.Uuid(), nullable=True))
    op.create_unique_constraint(
        op.f("uq_extraction_runs_retry_of_run_id"), "extraction_runs", ["retry_of_run_id"]
    )
    op.create_foreign_key(
        op.f("fk_extraction_runs_workspace_id_retry_of_run_id"),
        "extraction_runs",
        "extraction_runs",
        ["workspace_id", "retry_of_run_id"],
        ["workspace_id", "id"],
    )
    op.create_index(
        "ix_extraction_runs_workspace_listing",
        "extraction_runs",
        ["workspace_id", sa.text("created_at DESC"), sa.text("id DESC")],
    )


def downgrade() -> None:
    op.drop_index("ix_extraction_runs_workspace_listing", table_name="extraction_runs")
    op.drop_constraint(
        op.f("fk_extraction_runs_workspace_id_retry_of_run_id"),
        "extraction_runs",
        type_="foreignkey",
    )
    op.drop_constraint(
        op.f("uq_extraction_runs_retry_of_run_id"), "extraction_runs", type_="unique"
    )
    op.drop_column("extraction_runs", "retry_of_run_id")
