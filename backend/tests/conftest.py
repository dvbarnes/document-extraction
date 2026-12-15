"""Shared test fixtures.

Database tests run against a real PostgreSQL database named by
``TEST_DATABASE_URL`` (from the environment or ``backend/.env``). The suite drops
and recreates that database's ``public`` schema, so never point it at data you
want to keep. Without ``TEST_DATABASE_URL`` the database tests are skipped.
"""

import os
from collections.abc import Iterator

import pytest
from alembic import command
from alembic.config import Config
from pydantic import PostgresDsn
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import Engine, create_engine, text
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_engine, get_sessionmaker

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Safe placeholder settings so the app can be built in tests that never touch
# the database or object storage. Real environment variables take precedence.
_TEST_DEFAULTS = {
    "ENVIRONMENT": "test",
    "DATABASE_URL": "postgresql+psycopg://placeholder:placeholder@127.0.0.1:1/placeholder",
    "S3_BUCKET": "test-bucket",
    "S3_ACCESS_KEY_ID": "test-access-key",
    "S3_SECRET_ACCESS_KEY": "test-secret-key",
}
for _key, _value in _TEST_DEFAULTS.items():
    os.environ.setdefault(_key, _value)


class _TestSettings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")
    test_database_url: PostgresDsn | None = None


@pytest.fixture(autouse=True)
def _clear_cached_settings() -> Iterator[None]:
    caches = (get_settings, get_engine, get_sessionmaker)
    for cache in caches:
        cache.cache_clear()
    yield
    for cache in caches:
        cache.cache_clear()


@pytest.fixture(scope="session")
def database_url() -> str:
    url = _TestSettings().test_database_url
    if url is None:
        pytest.skip("TEST_DATABASE_URL is not set")
    return str(url)


def alembic_config(database_url: str) -> Config:
    config = Config(os.path.join(BACKEND_DIR, "alembic.ini"))
    config.set_main_option("script_location", os.path.join(BACKEND_DIR, "migrations"))
    config.attributes["database_url"] = database_url
    return config


def reset_schema(engine: Engine) -> None:
    with engine.begin() as connection:
        connection.execute(text("DROP SCHEMA public CASCADE"))
        connection.execute(text("CREATE SCHEMA public"))


@pytest.fixture(scope="session")
def migrated_engine(database_url: str) -> Iterator[Engine]:
    """An engine for a test database built from scratch by the migrations."""
    engine = create_engine(database_url)
    reset_schema(engine)
    command.upgrade(alembic_config(database_url), "head")
    yield engine
    engine.dispose()


@pytest.fixture
def db_session(migrated_engine: Engine) -> Iterator[Session]:
    """A session whose work is rolled back after the test.

    Code under test may commit: commits release savepoints inside an outer
    transaction that is always rolled back.
    """
    with migrated_engine.connect() as connection:
        outer = connection.begin()
        session = Session(bind=connection, join_transaction_mode="create_savepoint")
        try:
            yield session
        finally:
            session.close()
            outer.rollback()
