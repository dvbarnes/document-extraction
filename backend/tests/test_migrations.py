"""Migrations build, tear down and rebuild a real PostgreSQL database."""

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import Engine, inspect

from app.models import Base
from tests.conftest import alembic_config, reset_schema

pytestmark = pytest.mark.db

EXPECTED_TABLES = {
    "workspaces",
    "users",
    "workspace_memberships",
    "documents",
    "document_versions",
    "extraction_schemas",
    "extraction_schema_versions",
    "extraction_runs",
    "run_stages",
    "field_results",
    "review_revisions",
    "audit_events",
}


def app_tables(engine: Engine) -> set[str]:
    return set(inspect(engine).get_table_names()) - {"alembic_version"}


def test_migrations_build_fresh_database_and_roll_back(
    migrated_engine: Engine, database_url: str
) -> None:
    config = alembic_config(database_url)

    # From an empty schema up to the latest revision.
    reset_schema(migrated_engine)
    command.upgrade(config, "head")
    assert app_tables(migrated_engine) == EXPECTED_TABLES
    head = ScriptDirectory.from_config(config).get_current_head()
    with migrated_engine.connect() as connection:
        assert MigrationContext.configure(connection).get_current_revision() == head

    # All the way down leaves no application tables behind.
    command.downgrade(config, "base")
    assert app_tables(migrated_engine) == set()

    # And back up again, leaving the database as other tests expect it.
    command.upgrade(config, "head")
    assert app_tables(migrated_engine) == EXPECTED_TABLES


def test_models_match_migrations(migrated_engine: Engine) -> None:
    """Fails when a model changes without a matching migration."""
    with migrated_engine.connect() as connection:
        context = MigrationContext.configure(connection, opts={"compare_type": True})
        diff = compare_metadata(context, Base.metadata)
    assert diff == []


def test_timestamps_are_timezone_aware(migrated_engine: Engine) -> None:
    inspector = inspect(migrated_engine)
    for table in EXPECTED_TABLES:
        for column in inspector.get_columns(table):
            if column["name"].endswith("_at"):
                assert getattr(column["type"], "timezone", False), f"{table}.{column['name']}"
