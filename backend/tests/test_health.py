from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, create_engine

from app.db import get_engine
from app.main import create_app


@pytest.fixture
def client() -> Iterator[TestClient]:
    app = create_app()
    with TestClient(app) as test_client:
        yield test_client


def use_engine(client: TestClient, engine: Engine) -> None:
    client.app.dependency_overrides[get_engine] = lambda: engine  # type: ignore[attr-defined]


def test_liveness_does_not_need_database(client: TestClient) -> None:
    response = client.get("/api/health/live")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_readiness_reports_unavailable_database_without_leaking_details(
    client: TestClient,
) -> None:
    # Nothing listens on port 1, so the connection is refused.
    secret_url = "postgresql+psycopg://leaky-user:leaky-password@127.0.0.1:1/leaky-db"
    use_engine(client, create_engine(secret_url, connect_args={"connect_timeout": 1}))

    response = client.get("/api/health/ready")

    assert response.status_code == 503
    assert response.json() == {"status": "unavailable", "checks": {"database": "unavailable"}}
    for secret in ("leaky-user", "leaky-password", "leaky-db", "127.0.0.1"):
        assert secret not in response.text


@pytest.mark.db
def test_readiness_ok_with_database(client: TestClient, migrated_engine: Engine) -> None:
    use_engine(client, migrated_engine)

    response = client.get("/api/health/ready")

    assert response.status_code == 200
    assert response.json() == {"status": "ok", "checks": {"database": "ok"}}
