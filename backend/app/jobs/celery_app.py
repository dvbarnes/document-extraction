"""Celery application and tasks.

Start a worker:  ``celery -A app.jobs.celery_app worker --loglevel=INFO``
Start the sweep: ``celery -A app.jobs.celery_app beat --loglevel=INFO``
(one beat process only; ``worker --beat`` runs both for local development).

The API imports this module only to publish tasks. It never runs them.
"""

import uuid
from typing import Any

from celery import Celery

from app.config import Settings, get_settings
from app.db import get_sessionmaker
from app.jobs import service
from app.jobs.processing import process_run
from app.jobs.stages import get_handlers
from app.storage import S3Storage
from app.uploads.service import expire_stale_uploads

TASK_PROCESS_RUN = "jobs.process_run"
TASK_RECOVER_RUNS = "jobs.recover_runs"
TASK_EXPIRE_UPLOADS = "uploads.expire_stale"
HARD_LIMIT_MARGIN_SECONDS = 30


def make_celery(settings: Settings) -> Celery:
    app = Celery("document_extraction", broker=str(settings.redis_url))
    app.conf.update(
        task_serializer="json",
        accept_content=["json"],
        # Acknowledge after the task so a killed worker's message is redelivered.
        # Redelivery is safe: the database decides whether any work is left.
        task_acks_late=True,
        task_reject_on_worker_lost=True,
        worker_prefetch_multiplier=1,
        task_default_queue="extraction",
        task_ignore_result=True,
        task_soft_time_limit=settings.job_task_time_limit_seconds,
        task_time_limit=settings.job_task_time_limit_seconds + HARD_LIMIT_MARGIN_SECONDS,
        # Fail fast when Redis is down so API requests are not held up.
        broker_connection_timeout=2,
        broker_connection_retry_on_startup=True,
        broker_transport_options={
            "visibility_timeout": settings.job_lease_seconds,
            "socket_connect_timeout": 2,
            "socket_timeout": 5,
            "max_retries": 1,
        },
        beat_schedule={
            "recover-runs": {
                "task": TASK_RECOVER_RUNS,
                "schedule": float(settings.job_recovery_interval_seconds),
            },
            "expire-uploads": {"task": TASK_EXPIRE_UPLOADS, "schedule": 300.0},
        },
    )
    return app


celery_app = make_celery(get_settings())


@celery_app.task(name=TASK_PROCESS_RUN)  # type: ignore[untyped-decorator]
def process_run_task(run_id: str) -> str:
    outcome = process_run(
        get_sessionmaker(), get_settings(), uuid.UUID(run_id), get_handlers(), send_run
    )
    return outcome.value


@celery_app.task(name=TASK_RECOVER_RUNS)  # type: ignore[untyped-decorator]
def recover_runs_task() -> dict[str, Any]:
    with get_sessionmaker()() as session:
        report, sent = service.run_recovery_sweep(session, get_settings(), send_run)
    return {"requeued": report.requeued, "failed": report.failed, "dispatched": sent}


@celery_app.task(name=TASK_EXPIRE_UPLOADS)  # type: ignore[untyped-decorator]
def expire_uploads_task() -> int:
    with get_sessionmaker()() as session:
        return expire_stale_uploads(session, S3Storage(get_settings()))


def send_run(run_id: uuid.UUID, countdown: int = 0) -> None:
    """Publish a process-run message. Raises if the broker is unreachable."""
    celery_app.send_task(
        TASK_PROCESS_RUN, args=[str(run_id)], countdown=countdown, retry=False, queue="extraction"
    )
