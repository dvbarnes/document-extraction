"""require an extraction schema version's definition to be a JSON object

Revision ID: f4c8d2a6b1e7
Revises: e3b7c1d5a9f2
Create Date: 2026-12-16 19:00:00.000000

"""

from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "f4c8d2a6b1e7"
down_revision: str | Sequence[str] | None = "e3b7c1d5a9f2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_check_constraint(
        op.f("ck_extraction_schema_versions_def_is_object"),
        "extraction_schema_versions",
        "jsonb_typeof(definition) = 'object'",
    )


def downgrade() -> None:
    op.drop_constraint(
        op.f("ck_extraction_schema_versions_def_is_object"),
        "extraction_schema_versions",
        type_="check",
    )
