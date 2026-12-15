import pytest
from pydantic import ValidationError

from app.config import Environment, Settings

VALID = {
    "database_url": "postgresql+psycopg://user:hunter2@db.example:5432/app",
    "s3_bucket": "documents",
    "s3_access_key_id": "access",
    "s3_secret_access_key": "very-secret",
}


def make(**overrides: object) -> Settings:
    return Settings(_env_file=None, **{**VALID, **overrides})  # type: ignore[arg-type]


def test_valid_settings_load() -> None:
    settings = make(environment="production")
    assert settings.environment is Environment.PRODUCTION
    assert settings.database_url.hosts()[0]["host"] == "db.example"
    assert settings.cors_allowed_origins == ["http://localhost:5173"]


def test_settings_read_environment_variables(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_POOL_SIZE", "12")
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", '["https://app.example"]')
    settings = make()
    assert settings.database_pool_size == 12
    assert settings.cors_allowed_origins == ["https://app.example"]


def test_rejects_driver_other_than_psycopg() -> None:
    with pytest.raises(ValidationError, match="postgresql\\+psycopg"):
        make(database_url="postgresql://user:pw@localhost/app")


def test_rejects_non_postgres_url() -> None:
    with pytest.raises(ValidationError):
        make(database_url="mysql://user:pw@localhost/app")


@pytest.mark.parametrize(
    "missing", ["database_url", "s3_bucket", "s3_access_key_id", "s3_secret_access_key"]
)
def test_required_settings(missing: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(missing.upper(), raising=False)
    values = {k: v for k, v in VALID.items() if k != missing}
    with pytest.raises(ValidationError, match=missing):
        Settings(_env_file=None, **values)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("environment", "staging"),
        ("database_pool_size", 0),
        ("database_connect_timeout_seconds", 0),
        ("s3_bucket", "ab"),
        ("s3_endpoint_url", "not a url"),
    ],
)
def test_rejects_invalid_values(field: str, value: object) -> None:
    with pytest.raises(ValidationError, match=field):
        make(**{field: value})


def test_secrets_are_masked_in_repr() -> None:
    rendered = repr(make())
    assert "very-secret" not in rendered
    assert "access" not in rendered.split("s3_access_key_id=")[1].split(",")[0]
