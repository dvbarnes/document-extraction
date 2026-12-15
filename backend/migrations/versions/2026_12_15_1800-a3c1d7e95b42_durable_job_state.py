"""durable job state

Adds job columns to extraction_runs, the run_stages table, and renames the run
statuses to queued / processing / ready_for_review / failed / canceled.

Revision ID: a3c1d7e95b42
Revises: d58f0228cc2a
Create Date: 2026-12-15 18:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a3c1d7e95b42"
down_revision: str | Sequence[str] | None = "d58f0228cc2a"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

OLD_STATUSES = "status IN ('queued', 'running', 'succeeded', 'failed', 'canceled')"
NEW_STATUSES = "status IN ('queued', 'processing', 'ready_for_review', 'failed', 'canceled')"
TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.drop_constraint(op.f("ck_extraction_runs_status_valid"), "extraction_runs", type_="check")
    op.execute("UPDATE extraction_runs SET status = 'processing' WHERE status = 'running'")
    op.execute("UPDATE extraction_runs SET status = 'ready_for_review' WHERE status = 'succeeded'")
    op.create_check_constraint(
        op.f("ck_extraction_runs_status_valid"), "extraction_runs", NEW_STATUSES
    )

    op.add_column("extraction_runs", sa.Column("error_code", sa.String(length=50), nullable=True))
    op.add_column(
        "extraction_runs", sa.Column("idempotency_key", sa.String(length=200), nullable=True)
    )
    op.add_column(
        "extraction_runs", sa.Column("current_stage", sa.String(length=30), nullable=True)
    )
    op.add_column(
        "extraction_runs",
        sa.Column("claim_generation", sa.Integer(), server_default=sa.text("0"), nullable=False),
    )
    op.add_column("extraction_runs", sa.Column("lease_expires_at", TS, nullable=True))
    op.add_column("extraction_runs", sa.Column("next_attempt_at", TS, nullable=True))
    op.add_column("extraction_runs", sa.Column("dispatched_at", TS, nullable=True))
    # Runs that were already queued have never been sent: dispatched_at stays null.
    op.create_unique_constraint(
        op.f("uq_extraction_runs_workspace_id_idempotency_key"),
        "extraction_runs",
        ["workspace_id", "idempotency_key"],
    )
    op.create_check_constraint(
        op.f("ck_extraction_runs_claim_generation_nonnegative"),
        "extraction_runs",
        "claim_generation >= 0",
    )
    op.create_index(
        "ix_extraction_runs_status_dispatch", "extraction_runs", ["status", "dispatched_at"]
    )

    op.create_table(
        "run_stages",
        sa.Column("id", sa.UUID(), server_default=sa.text("gen_random_uuid()"), nullable=False),
        sa.Column("workspace_id", sa.UUID(), nullable=False),
        sa.Column("run_id", sa.UUID(), nullable=False),
        sa.Column("name", sa.String(length=30), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(length=20), server_default="pending", nullable=False),
        sa.Column("attempts", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("output", sa.dialects.postgresql.JSONB(), nullable=True),
        sa.Column("error_code", sa.String(length=50), nullable=True),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("started_at", TS, nullable=True),
        sa.Column("completed_at", TS, nullable=True),
        sa.Column("created_at", TS, server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", TS, server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint(
            "status IN ('pending', 'processing', 'completed', 'failed')",
            name=op.f("ck_run_stages_status_valid"),
        ),
        sa.CheckConstraint("attempts >= 0", name=op.f("ck_run_stages_attempts_nonnegative")),
        sa.ForeignKeyConstraint(
            ["workspace_id", "run_id"],
            ["extraction_runs.workspace_id", "extraction_runs.id"],
            name=op.f("fk_run_stages_workspace_id_run_id"),
        ),
        sa.ForeignKeyConstraint(
            ["workspace_id"], ["workspaces.id"], name=op.f("fk_run_stages_workspace_id")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_run_stages")),
        sa.UniqueConstraint("run_id", "name", name=op.f("uq_run_stages_run_id_name")),
        sa.UniqueConstraint("run_id", "position", name=op.f("uq_run_stages_run_id_position")),
    )
    op.create_index(op.f("ix_run_stages_run_id"), "run_stages", ["run_id"], unique=False)
    op.create_index(
        op.f("ix_run_stages_workspace_id"), "run_stages", ["workspace_id"], unique=False
    )

    # Give existing runs their stage rows so status APIs can treat all runs alike.
    op.execute(
        """
        INSERT INTO run_stages (workspace_id, run_id, name, position, status, completed_at)
        SELECT r.workspace_id, r.id, s.name, s.position,
               CASE WHEN r.status = 'ready_for_review' THEN 'completed' ELSE 'pending' END,
               CASE WHEN r.status = 'ready_for_review' THEN r.completed_at END
        FROM extraction_runs r
        CROSS JOIN (VALUES ('parsing', 1), ('extraction', 2), ('validation', 3))
            AS s(name, position)
        """
    )


def downgrade() -> None:
    op.drop_table("run_stages")
    op.drop_index("ix_extraction_runs_status_dispatch", table_name="extraction_runs")
    op.drop_constraint(
        op.f("ck_extraction_runs_claim_generation_nonnegative"), "extraction_runs", type_="check"
    )
    op.drop_constraint(
        op.f("uq_extraction_runs_workspace_id_idempotency_key"), "extraction_runs", type_="unique"
    )
    for column in (
        "dispatched_at",
        "next_attempt_at",
        "lease_expires_at",
        "claim_generation",
        "current_stage",
        "idempotency_key",
        "error_code",
    ):
        op.drop_column("extraction_runs", column)
    op.drop_constraint(op.f("ck_extraction_runs_status_valid"), "extraction_runs", type_="check")
    op.execute("UPDATE extraction_runs SET status = 'running' WHERE status = 'processing'")
    op.execute("UPDATE extraction_runs SET status = 'succeeded' WHERE status = 'ready_for_review'")
    op.create_check_constraint(
        op.f("ck_extraction_runs_status_valid"), "extraction_runs", OLD_STATUSES
    )
