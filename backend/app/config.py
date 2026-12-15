"""Typed application configuration loaded from environment variables.

Every setting can be supplied as an environment variable or in a local ``.env``
file. See ``backend/.env.example`` for documented, safe example values.
"""

from enum import StrEnum
from functools import lru_cache

from pydantic import AnyHttpUrl, Field, PostgresDsn, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Environment(StrEnum):
    DEVELOPMENT = "development"
    TEST = "test"
    PRODUCTION = "production"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    environment: Environment = Environment.DEVELOPMENT

    # PostgreSQL. Must use the psycopg (v3) driver, e.g.
    # postgresql+psycopg://user:password@localhost:5432/dbname
    database_url: PostgresDsn
    database_pool_size: int = Field(default=5, ge=1, le=100)
    database_connect_timeout_seconds: int = Field(default=5, ge=1, le=60)

    # Private S3-compatible object storage for PDFs and other binary artifacts.
    # The database stores only object keys, never file bytes.
    s3_endpoint_url: AnyHttpUrl | None = None
    s3_region: str = "us-east-1"
    s3_bucket: str = Field(min_length=3, max_length=63)
    s3_access_key_id: SecretStr
    s3_secret_access_key: SecretStr

    # Browser origins allowed to call the API.
    cors_allowed_origins: list[str] = ["http://localhost:5173"]

    @field_validator("database_url")
    @classmethod
    def _require_psycopg_driver(cls, value: PostgresDsn) -> PostgresDsn:
        if value.scheme != "postgresql+psycopg":
            raise ValueError("database_url must use the 'postgresql+psycopg' scheme")
        return value


@lru_cache
def get_settings() -> Settings:
    # Required values come from the environment or .env.
    return Settings()
