"""Durable job behavior against real PostgreSQL.

These tests commit for real (workers use separate sessions and threads), so a
fixture truncates every table afterwards. No Redis is needed: the queue is a
recording fake, except in the broker outage test which points Celery at a port
where nothing listens.
"""

import hashlib
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import Engine, func, select, text, update
from sqlalchemy.orm import Session, sessionmaker

from app.config import Settings, get_settings
from app.db import get_session
from app.jobs import service
from app.jobs.api import get_sender
from app.jobs.celery_app import make_celery
from app.jobs.processing import ProcessOutcome, process_run
from app.jobs.stages import (
    FieldResultData,
    PermanentStageError,
    StageContext,
    StageHandler,
    StageOutput,
    TransientStageError,
)
from app.jobs.states import (
    RUN_TRANSITIONS,
    STAGE_NAMES,
    InvalidTransitionError,
    RunStatus,
    check_transition,
)
from app.main import create_app
from app.models import (
    Document,
    DocumentVersion,
    ExtractionRun,
    ExtractionSchema,
    ExtractionSchemaVersion,
    FieldResult,
    ReviewRevision,
    RunStage,
    User,
    Workspace,
)

pytestmark = pytest.mark.db


@dataclass
class Env:
    workspace_id: uuid.UUID
    document_version_id: uuid.UUID
    schema_version_id: uuid.UUID


class Queue:
    """A fake broker that records what would be published."""

    def __init__(self) -> None:
        self.sent: list[tuple[uuid.UUID, int]] = []
        self.down = False

    def __call__(self, run_id: uuid.UUID, countdown: int = 0) -> None:
        if self.down:
            raise ConnectionError("broker unreachable: redis://user:secret@host")
        self.sent.append((run_id, countdown))


@pytest.fixture
def sessions(migrated_engine: Engine) -> Iterator[sessionmaker[Session]]:
    yield sessionmaker(bind=migrated_engine, expire_on_commit=False)
    with migrated_engine.begin() as connection:
        connection.execute(text("TRUNCATE workspaces, users CASCADE"))


@pytest.fixture
def settings() -> Settings:
    return get_settings().model_copy(
        update={
            "job_max_attempts": 3,
            "job_retry_backoff_seconds": 10,
            "job_dispatch_grace_seconds": 60,
        }
    )


@pytest.fixture
def queue() -> Queue:
    return Queue()


@pytest.fixture
def env(sessions: sessionmaker[Session]) -> Env:
    with sessions() as session, session.begin():
        workspace = Workspace(name="Acme", slug="acme")
        session.add(workspace)
        session.flush()
        document = Document(workspace_id=workspace.id, title="Invoice")
        schema = ExtractionSchema(workspace_id=workspace.id, name="Invoices")
        session.add_all([document, schema])
        session.flush()
        version = DocumentVersion(
            workspace_id=workspace.id,
            document_id=document.id,
            version_number=1,
            object_key=f"k/{uuid.uuid4()}.pdf",
            original_filename="invoice.pdf",
            content_type="application/pdf",
            size_bytes=1,
            sha256=hashlib.sha256(b"x").hexdigest(),
            status="ready",
        )
        schema_version = ExtractionSchemaVersion(
            workspace_id=workspace.id, schema_id=schema.id, version_number=1, definition={}
        )
        session.add_all([version, schema_version])
        session.flush()
        return Env(workspace.id, version.id, schema_version.id)


def new_run(sessions: sessionmaker[Session], env: Env, key: str | None = None) -> uuid.UUID:
    with sessions() as session:
        return service.create_run(
            session,
            workspace_id=env.workspace_id,
            document_version_id=env.document_version_id,
            schema_version_id=env.schema_version_id,
            idempotency_key=key,
        ).run.id


class Handlers:
    """Stage handlers that count calls and can be told to fail."""

    def __init__(self) -> None:
        self.calls: dict[str, int] = {name: 0 for name in STAGE_NAMES}
        self.failures: dict[str, list[Exception]] = {}
        self.lock = threading.Lock()

    def as_dict(self) -> dict[str, StageHandler]:
        return {name: self._make(name) for name in STAGE_NAMES}

    def _make(self, name: str) -> StageHandler:
        def handler(context: StageContext) -> StageOutput:
            with self.lock:
                self.calls[name] += 1
                pending = self.failures.get(name, [])
                error = pending.pop(0) if pending else None
            if error is not None:
                raise error
            if name == "extraction":
                assert context.previous_outputs["parsing"] == {"pages": 2}
                return StageOutput(
                    data={"fields": 2},
                    field_results=[
                        FieldResultData("total", 12.5, Decimal("0.9")),
                        FieldResultData("vendor", "Acme"),
                    ],
                )
            return StageOutput(data={"pages": 2} if name == "parsing" else {})

        return handler


def run_state(sessions: sessionmaker[Session], run_id: uuid.UUID) -> ExtractionRun:
    with sessions() as session:
        return session.scalars(select(ExtractionRun).where(ExtractionRun.id == run_id)).one()


def stage_rows(sessions: sessionmaker[Session], run_id: uuid.UUID) -> dict[str, RunStage]:
    with sessions() as session:
        rows = session.scalars(select(RunStage).where(RunStage.run_id == run_id)).all()
        return {row.name: row for row in rows}


def count(sessions: sessionmaker[Session], model: type) -> int:
    with sessions() as session:
        return session.scalar(select(func.count()).select_from(model)) or 0


def make_due(sessions: sessionmaker[Session], run_id: uuid.UUID) -> None:
    with sessions() as session, session.begin():
        session.execute(
            update(ExtractionRun)
            .where(ExtractionRun.id == run_id)
            .values(next_attempt_at=func.now() - text("interval '1 second'"))
        )


def expire_lease(sessions: sessionmaker[Session], run_id: uuid.UUID) -> None:
    with sessions() as session, session.begin():
        session.execute(
            update(ExtractionRun)
            .where(ExtractionRun.id == run_id)
            .values(lease_expires_at=func.now() - text("interval '1 second'"))
        )


def run_once(
    sessions: sessionmaker[Session],
    settings: Settings,
    run_id: uuid.UUID,
    handlers: Handlers,
    queue: Queue,
) -> ProcessOutcome:
    return process_run(sessions, settings, run_id, handlers.as_dict(), queue)


# --- State machine ----------------------------------------------------------------


def test_only_documented_transitions_are_allowed() -> None:
    check_transition(RunStatus.QUEUED, RunStatus.PROCESSING)
    check_transition(RunStatus.PROCESSING, RunStatus.QUEUED)
    check_transition(RunStatus.PROCESSING, RunStatus.READY_FOR_REVIEW)
    with pytest.raises(InvalidTransitionError):
        check_transition(RunStatus.QUEUED, RunStatus.READY_FOR_REVIEW)
    for final in (RunStatus.READY_FOR_REVIEW, RunStatus.FAILED, RunStatus.CANCELED):
        assert RUN_TRANSITIONS[final] == frozenset()


def test_database_rejects_unknown_status(sessions: sessionmaker[Session], env: Env) -> None:
    run_id = new_run(sessions, env)
    with pytest.raises(Exception, match="status_valid"), sessions() as session, session.begin():
        session.execute(
            update(ExtractionRun).where(ExtractionRun.id == run_id).values(status="running")
        )


def test_lease_must_outlast_task_limit() -> None:
    with pytest.raises(ValidationError, match="job_lease_seconds"):
        get_settings().model_copy(update={}).__class__(
            **{**get_settings().model_dump(), "job_lease_seconds": 100}
        )


# --- Happy path ---------------------------------------------------------------------


def test_run_progresses_through_every_stage(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    assert run_state(sessions, run_id).status == "queued"
    assert [s.status for s in stage_rows(sessions, run_id).values()] == ["pending"] * 3

    handlers = Handlers()
    assert run_once(sessions, settings, run_id, handlers, queue) is ProcessOutcome.READY_FOR_REVIEW

    run = run_state(sessions, run_id)
    assert run.status == "ready_for_review"
    assert run.completed_at is not None and run.lease_expires_at is None
    assert all(s.status == "completed" for s in stage_rows(sessions, run_id).values())
    assert handlers.calls == {"parsing": 1, "extraction": 1, "validation": 1}
    assert count(sessions, FieldResult) == 2


# --- Duplicate delivery -----------------------------------------------------------


def test_duplicate_delivery_does_not_repeat_work_or_touch_reviews(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    handlers = Handlers()
    run_once(sessions, settings, run_id, handlers, queue)

    with sessions() as session, session.begin():
        reviewer = User(email="r@example.com", display_name="R")
        session.add(reviewer)
        session.flush()
        session.add(
            ReviewRevision(
                workspace_id=env.workspace_id,
                run_id=run_id,
                revision_number=1,
                status="draft",
                values={"total": 99},
                reviewer_id=reviewer.id,
            )
        )

    for _ in range(3):
        assert run_once(sessions, settings, run_id, handlers, queue) is ProcessOutcome.SKIPPED

    assert handlers.calls == {"parsing": 1, "extraction": 1, "validation": 1}
    assert count(sessions, FieldResult) == 2
    with sessions() as session:
        revision = session.scalars(select(ReviewRevision)).one()
        assert revision.values == {"total": 99} and revision.revision_number == 1


def test_repeated_completion_of_a_stage_is_a_noop(
    sessions: sessionmaker[Session], env: Env, settings: Settings
) -> None:
    run_id = new_run(sessions, env)
    with sessions() as session:
        claim = service.claim_run(session, run_id, settings)
    assert claim is not None
    with sessions() as session:
        stage = service.begin_next_stage(session, claim, settings)
    assert stage is not None
    output = StageOutput(field_results=[FieldResultData("total", 1)])
    with sessions() as session:
        first = service.complete_stage(session, claim, stage, output, settings)
    with sessions() as session:
        second = service.complete_stage(session, claim, stage, output, settings)
    assert first is service.CompletionResult.STAGE_DONE
    assert second is service.CompletionResult.STALE
    assert count(sessions, FieldResult) == 1


# --- Retries --------------------------------------------------------------------------


def test_transient_failure_retries_with_backoff_then_succeeds(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    handlers = Handlers()
    handlers.failures["parsing"] = [TransientStageError("upstream_unavailable", "Try later.")]

    outcome = run_once(sessions, settings, run_id, handlers, queue)
    assert outcome is ProcessOutcome.RETRY_SCHEDULED
    run = run_state(sessions, run_id)
    assert run.status == "queued" and run.next_attempt_at is not None
    assert queue.sent == [(run_id, 10)]
    assert stage_rows(sessions, run_id)["parsing"].error_code == "upstream_unavailable"

    # A message that arrives before the backoff has passed does nothing.
    assert run_once(sessions, settings, run_id, handlers, queue) is ProcessOutcome.SKIPPED

    make_due(sessions, run_id)
    assert run_once(sessions, settings, run_id, handlers, queue) is ProcessOutcome.READY_FOR_REVIEW
    assert stage_rows(sessions, run_id)["parsing"].attempts == 2
    assert handlers.calls["parsing"] == 2 and handlers.calls["extraction"] == 1


def test_backoff_doubles_up_to_the_cap(settings: Settings) -> None:
    capped = settings.model_copy(update={"job_retry_backoff_max_seconds": 25})
    assert [service.retry_delay_seconds(capped, n) for n in (1, 2, 3, 4)] == [10, 20, 25, 25]


def test_retry_exhaustion_fails_the_run_with_an_actionable_state(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    handlers = Handlers()
    handlers.failures["extraction"] = [
        TransientStageError("model_busy", "The extraction service is busy.") for _ in range(10)
    ]

    outcomes = []
    for _ in range(5):
        make_due(sessions, run_id)
        outcomes.append(run_once(sessions, settings, run_id, handlers, queue))
    assert outcomes == [
        ProcessOutcome.RETRY_SCHEDULED,
        ProcessOutcome.RETRY_SCHEDULED,
        ProcessOutcome.FAILED,
        ProcessOutcome.SKIPPED,
        ProcessOutcome.SKIPPED,
    ]
    assert handlers.calls["extraction"] == 3  # bounded by job_max_attempts

    run = run_state(sessions, run_id)
    assert run.status == "failed"
    assert run.error_code == "model_busy"
    assert run.error_message == "The extraction service is busy. Gave up after 3 attempts."
    stages = stage_rows(sessions, run_id)
    assert (stages["parsing"].status, stages["extraction"].status) == ("completed", "failed")
    assert stages["validation"].status == "pending"
    assert run.current_stage == "extraction"


def test_permanent_failure_stops_immediately(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    handlers = Handlers()
    handlers.failures["parsing"] = [PermanentStageError("pdf_unreadable", "The PDF is corrupt.")]
    assert run_once(sessions, settings, run_id, handlers, queue) is ProcessOutcome.FAILED
    run = run_state(sessions, run_id)
    assert (run.status, run.error_code, run.error_message) == (
        "failed",
        "pdf_unreadable",
        "The PDF is corrupt.",
    )
    assert handlers.calls["parsing"] == 1 and queue.sent == []


def test_unexpected_errors_are_retried_but_never_leak_their_text(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    handlers = Handlers()
    handlers.failures["parsing"] = [RuntimeError("password=hunter2 in /srv/secret.pdf")] * 3
    for _ in range(3):
        make_due(sessions, run_id)
        run_once(sessions, settings, run_id, handlers, queue)
    run = run_state(sessions, run_id)
    assert run.status == "failed" and run.error_code == "unexpected_error"
    stored = f"{run.error_message} {stage_rows(sessions, run_id)['parsing'].error_message}"
    assert "hunter2" not in stored and "secret" not in stored


def test_missing_stage_handler_is_a_permanent_failure(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    assert process_run(sessions, settings, run_id, {}, queue) is ProcessOutcome.FAILED
    assert run_state(sessions, run_id).error_code == "stage_not_implemented"


# --- Crash recovery -------------------------------------------------------------


def test_crashed_worker_is_recovered_and_the_zombie_cannot_write(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    # The worker claims the run and starts parsing, then the process is killed.
    with sessions() as session:
        claim = service.claim_run(session, run_id, settings)
    assert claim is not None
    with sessions() as session:
        stage = service.begin_next_stage(session, claim, settings)
    assert stage is not None

    # Nothing is recovered while the lease is valid.
    with sessions() as session:
        assert service.recover_interrupted_runs(session, settings) == service.RecoveryReport()

    expire_lease(sessions, run_id)
    with sessions() as session:
        report, sent = service.run_recovery_sweep(session, settings, queue)
    assert (report.requeued, report.failed, sent) == (1, 0, 1)
    assert queue.sent == [(run_id, 0)]
    assert run_state(sessions, run_id).status == "queued"

    # The old process comes back and tries to finish: it is refused.
    with sessions() as session:
        late = service.complete_stage(
            session, claim, stage, StageOutput(field_results=[FieldResultData("x", 1)]), settings
        )
    assert late is service.CompletionResult.STALE
    assert count(sessions, FieldResult) == 0

    handlers = Handlers()
    assert run_once(sessions, settings, run_id, handlers, queue) is ProcessOutcome.READY_FOR_REVIEW
    assert stage_rows(sessions, run_id)["parsing"].attempts == 2


def test_run_that_keeps_killing_its_worker_fails_instead_of_looping(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    for _ in range(settings.job_max_attempts):
        with sessions() as session:
            claim = service.claim_run(session, run_id, settings)
        assert claim is not None
        with sessions() as session:
            assert service.begin_next_stage(session, claim, settings) is not None
        expire_lease(sessions, run_id)
        with sessions() as session:
            service.recover_interrupted_runs(session, settings)
    run = run_state(sessions, run_id)
    assert run.status == "failed" and run.error_code == "worker_lost"
    assert "Start a new extraction run" in (run.error_message or "")


# --- Broker outage and enqueue/commit gap -----------------------------------------


def test_run_survives_a_crash_between_commit_and_dispatch(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)  # committed, but the process died before sending
    assert queue.sent == []

    with sessions() as session:
        _, sent = service.run_recovery_sweep(session, settings, queue)
    assert sent == 1 and queue.sent == [(run_id, 0)]

    # Within the grace period the sweep does not send it again...
    with sessions() as session:
        assert service.dispatch_runs(session, settings, queue) == 0
    # ...but if the message was lost (Redis flushed) it is re-sent afterwards.
    with sessions() as session, session.begin():
        session.execute(
            update(ExtractionRun).values(dispatched_at=func.now() - text("interval '1 hour'"))
        )
    with sessions() as session:
        assert service.dispatch_runs(session, settings, queue) == 1
    assert queue.sent == [(run_id, 0), (run_id, 0)]

    # Once running, the sweep leaves it alone.
    with sessions() as session:
        assert service.claim_run(session, run_id, settings) is not None
    with sessions() as session:
        assert service.dispatch_runs(session, settings, queue) == 0


def test_broker_outage_keeps_runs_queued_and_recoverable(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    first, second = new_run(sessions, env), new_run(sessions, env)
    queue.down = True
    with sessions() as session:
        assert service.dispatch_runs(session, settings, queue) == 0  # does not raise
    for run_id in (first, second):
        run = run_state(sessions, run_id)
        assert run.status == "queued" and run.dispatched_at is None

    queue.down = False
    with sessions() as session:
        assert service.dispatch_runs(session, settings, queue) == 2
    assert {run_id for run_id, _ in queue.sent} == {first, second}


def test_celery_publish_fails_fast_when_redis_is_down(settings: Settings) -> None:
    dead = settings.model_copy(update={"redis_url": "redis://127.0.0.1:1/0"})
    app = make_celery(dead)
    started = time.monotonic()
    with pytest.raises(Exception):  # noqa: B017, PT011 - kombu raises OperationalError
        app.send_task("jobs.process_run", args=[str(uuid.uuid4())], retry=False)
    assert time.monotonic() - started < 15


# --- Concurrency ---------------------------------------------------------------


def run_in_threads(count_: int, work: Callable[[int], object]) -> list[object]:
    barrier = threading.Barrier(count_)

    def task(index: int) -> object:
        barrier.wait()
        return work(index)

    with ThreadPoolExecutor(max_workers=count_) as pool:
        return list(pool.map(task, range(count_)))


def test_concurrent_claims_have_exactly_one_winner(
    sessions: sessionmaker[Session], env: Env, settings: Settings
) -> None:
    run_id = new_run(sessions, env)

    def claim(_: int) -> object:
        with sessions() as session:
            return service.claim_run(session, run_id, settings)

    results = run_in_threads(8, claim)
    assert sum(r is not None for r in results) == 1
    assert run_state(sessions, run_id).claim_generation == 1


def test_concurrent_workers_complete_a_run_once(
    sessions: sessionmaker[Session], env: Env, settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    handlers = Handlers()

    results = run_in_threads(6, lambda _: run_once(sessions, settings, run_id, handlers, queue))
    assert results.count(ProcessOutcome.READY_FOR_REVIEW) == 1
    assert results.count(ProcessOutcome.SKIPPED) == 5
    assert handlers.calls == {"parsing": 1, "extraction": 1, "validation": 1}
    assert count(sessions, FieldResult) == 2
    assert run_state(sessions, run_id).status == "ready_for_review"


def test_concurrent_creates_with_one_idempotency_key_make_one_run(
    sessions: sessionmaker[Session], env: Env
) -> None:
    ids = run_in_threads(8, lambda _: new_run(sessions, env, key="upload-1"))
    assert len(set(ids)) == 1
    assert count(sessions, ExtractionRun) == 1
    assert count(sessions, RunStage) == 3


def test_concurrent_sweeps_dispatch_each_run_once(
    sessions: sessionmaker[Session], env: Env, settings: Settings
) -> None:
    for _ in range(5):
        new_run(sessions, env)
    queue = Queue()

    def sweep(_: int) -> object:
        with sessions() as session:
            return service.dispatch_runs(session, settings, queue)

    run_in_threads(4, sweep)
    assert len(queue.sent) == 5 and len({run_id for run_id, _ in queue.sent}) == 5


# --- HTTP API -------------------------------------------------------------------


@pytest.fixture
def client(sessions: sessionmaker[Session], queue: Queue) -> Iterator[TestClient]:
    app = create_app()

    def override_session() -> Iterator[Session]:
        with sessions() as session:
            yield session

    app.dependency_overrides[get_session] = override_session
    app.dependency_overrides[get_sender] = lambda: queue
    yield TestClient(app)


def test_api_returns_a_reference_without_running_anything(
    client: TestClient, env: Env, queue: Queue
) -> None:
    body = {
        "workspace_id": str(env.workspace_id),
        "document_version_id": str(env.document_version_id),
        "schema_version_id": str(env.schema_version_id),
    }
    response = client.post("/api/extraction-runs", json=body, headers={"Idempotency-Key": "k1"})
    assert response.status_code == 202
    reference = response.json()
    assert reference["status"] == "queued"
    assert queue.sent == [(uuid.UUID(reference["id"]), 0)]

    replay = client.post("/api/extraction-runs", json=body, headers={"Idempotency-Key": "k1"})
    assert replay.status_code == 200 and replay.json()["id"] == reference["id"]
    assert len(queue.sent) == 1  # a replay does not enqueue again

    other = {**body, "document_version_id": str(uuid.uuid4())}
    assert (
        client.post(
            "/api/extraction-runs", json=other, headers={"Idempotency-Key": "k2"}
        ).status_code
        == 404
    )
    status = client.get(reference["status_url"]).json()
    assert status["status"] == "queued"
    assert status["progress"] == {"completed_stages": 0, "total_stages": 3, "percent": 0}
    assert [s["name"] for s in status["stages"]] == list(STAGE_NAMES)


def test_api_conflict_when_key_is_reused_for_another_request(
    client: TestClient, env: Env, sessions: sessionmaker[Session]
) -> None:
    body = {
        "workspace_id": str(env.workspace_id),
        "document_version_id": str(env.document_version_id),
        "schema_version_id": str(env.schema_version_id),
    }
    client.post("/api/extraction-runs", json=body, headers={"Idempotency-Key": "k"})
    with sessions() as session, session.begin():
        other_version = DocumentVersion(
            workspace_id=env.workspace_id,
            document_id=session.scalars(select(Document.id)).one(),
            version_number=2,
            object_key=f"k/{uuid.uuid4()}.pdf",
            original_filename="b.pdf",
            content_type="application/pdf",
            size_bytes=1,
            sha256=hashlib.sha256(b"y").hexdigest(),
            status="ready",
        )
        session.add(other_version)
        session.flush()
        other_id = other_version.id
    response = client.post(
        "/api/extraction-runs",
        json={**body, "document_version_id": str(other_id)},
        headers={"Idempotency-Key": "k"},
    )
    assert response.status_code == 409


def test_api_still_accepts_work_while_the_queue_is_down_and_status_comes_from_the_database(
    client: TestClient, env: Env, queue: Queue, sessions: sessionmaker[Session], settings: Settings
) -> None:
    queue.down = True
    response = client.post(
        "/api/extraction-runs",
        json={
            "workspace_id": str(env.workspace_id),
            "document_version_id": str(env.document_version_id),
            "schema_version_id": str(env.schema_version_id),
        },
    )
    assert response.status_code == 202
    run_id = uuid.UUID(response.json()["id"])
    assert queue.sent == []

    # Redis comes back; the sweep sends it; a worker finishes it.
    queue.down = False
    with sessions() as session:
        service.run_recovery_sweep(session, settings, queue)
    assert queue.sent == [(run_id, 0)]
    run_once(sessions, settings, run_id, Handlers(), queue)

    status = client.get(response.json()["status_url"]).json()
    assert status["status"] == "ready_for_review"
    assert status["progress"]["percent"] == 100 and status["error"] is None


def test_api_reports_failures_with_safe_details(
    client: TestClient, env: Env, sessions: sessionmaker[Session], settings: Settings, queue: Queue
) -> None:
    run_id = new_run(sessions, env)
    handlers = Handlers()
    handlers.failures["parsing"] = [PermanentStageError("pdf_unreadable", "The PDF is corrupt.")]
    run_once(sessions, settings, run_id, handlers, queue)
    status = client.get(
        f"/api/extraction-runs/{run_id}", params={"workspace_id": str(env.workspace_id)}
    ).json()
    assert status["status"] == "failed"
    assert status["error"] == {"code": "pdf_unreadable", "message": "The PDF is corrupt."}
    assert status["stages"][0]["status"] == "failed"
    # A different workspace cannot see the run.
    other = client.get(f"/api/extraction-runs/{run_id}", params={"workspace_id": str(uuid.uuid4())})
    assert other.status_code == 404
