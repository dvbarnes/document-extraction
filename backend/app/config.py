"""Typed application configuration loaded from environment variables.

Every setting can be supplied as an environment variable or in a local ``.env``
file. See ``backend/.env.example`` for documented, safe example values.
"""

from enum import StrEnum
from functools import lru_cache

from pydantic import (
    AnyHttpUrl,
    Field,
    PostgresDsn,
    RedisDsn,
    SecretStr,
    field_validator,
    model_validator,
)
from pydantic_settings import BaseSettings, SettingsConfigDict


class Environment(StrEnum):
    DEVELOPMENT = "development"
    TEST = "test"
    PRODUCTION = "production"


class ScannerBackend(StrEnum):
    CLAMAV = "clamav"
    DISABLED = "disabled"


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

    # Uploads. The maximum is enforced before presigning and again on the stored bytes.
    upload_max_bytes: int = Field(default=50 * 1024 * 1024, ge=1024, le=1024**3)
    upload_url_expiry_seconds: int = Field(default=900, ge=30, le=86400)
    # Malware scanning. "clamav" talks to a clamd daemon; "disabled" skips scanning
    # and is refused in production.
    scanner_backend: ScannerBackend = ScannerBackend.CLAMAV
    clamd_host: str = "localhost"
    clamd_port: int = Field(default=3310, ge=1, le=65535)
    clamd_timeout_seconds: int = Field(default=30, ge=1, le=600)

    # Browser origins allowed to call the API.
    cors_allowed_origins: list[str] = ["http://localhost:5173"]

    # Redis is only the Celery transport. PostgreSQL holds the authoritative job
    # state, so losing the queue never loses a run (see README, "Background jobs").
    redis_url: RedisDsn = RedisDsn("redis://localhost:6379/0")
    # Most times one stage is tried, counting the first try and crash recoveries.
    job_max_attempts: int = Field(default=3, ge=1, le=10)
    job_retry_backoff_seconds: int = Field(default=10, ge=1, le=3600)
    job_retry_backoff_max_seconds: int = Field(default=300, ge=1, le=86400)
    # Soft time limit for one worker task (all remaining stages of a run). The
    # hard limit is this plus 30 seconds.
    job_task_time_limit_seconds: int = Field(default=900, ge=30, le=86400)
    # How long a worker owns a run without renewing. Must outlast the hard limit.
    job_lease_seconds: int = Field(default=1200, ge=60, le=172800)
    # How often the recovery sweep runs, and how long a dispatched run may stay
    # queued before the sweep sends it again.
    job_recovery_interval_seconds: int = Field(default=30, ge=5, le=3600)
    job_dispatch_grace_seconds: int = Field(default=120, ge=5, le=86400)

    @model_validator(mode="after")
    def _check_scanner(self) -> "Settings":
        if (
            self.environment == Environment.PRODUCTION
            and self.scanner_backend == ScannerBackend.DISABLED
        ):
            raise ValueError("scanner_backend must not be 'disabled' in production")
        return self

    @model_validator(mode="after")
    def _check_job_timings(self) -> "Settings":
        if self.job_lease_seconds <= self.job_task_time_limit_seconds + 30:
            raise ValueError(
                "job_lease_seconds must be greater than job_task_time_limit_seconds + 30"
            )
        if self.job_retry_backoff_max_seconds < self.job_retry_backoff_seconds:
            raise ValueError(
                "job_retry_backoff_max_seconds must be at least job_retry_backoff_seconds"
            )
        return self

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
