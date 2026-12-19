"""Review of a document's current extraction: read, save a draft, approve, re-run.

The page and the API are addressed by document. The server resolves the
document's *current run*: the newest run that finished (``ready_for_review``).
A newer run that is queued, processing or failed is reported as ``rerun`` while
the previous values stay current and read-only. Older runs and revisions are
history and are never returned.

``ReviewRevision.values`` is ``{"format_version": 1, "fields": {<field id>: value}}``.
Every save appends a revision (``revision_number`` = highest + 1, from 1).
Saves are optimistic: they name the run and revision they were based on.

Functions open their own transaction: pass a session with none in progress.
"""

import uuid
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import Settings
from app.jobs import service as jobs
from app.jobs.service import Sender
from app.jobs.states import RunStatus
from app.models import (
    AuditEvent,
    Document,
    DocumentVersion,
    ExtractionRun,
    ExtractionSchema,
    ExtractionSchemaVersion,
    FieldResult,
    ReviewRevision,
    RunStage,
    Workspace,
    WorkspaceMembership,
)
from app.reviews import validation

REVIEW_ROLES = frozenset({"owner", "admin", "reviewer"})
READ_ROLES = frozenset({"owner", "admin", "reviewer", "viewer"})
VALUES_FORMAT_VERSION = 1
UNFINISHED = (RunStatus.QUEUED, RunStatus.PROCESSING)


class NotFoundError(Exception):
    """Missing, in another workspace, or the caller's role does not allow it."""


class RunReplacedError(Exception):
    """The run the save was based on is no longer the document's current run."""


class StaleRevisionError(Exception):
    """Someone saved a newer revision since the one the save was based on."""


class RerunInProgressError(Exception):
    pass


class NoReadyVersionError(Exception):
    """The document has no file that passed the upload checks."""


class SchemaRequiredError(Exception):
    """The first extraction of a document must name a schema."""


@dataclass(frozen=True)
class Issue:
    field_id: str
    code: str
    message: str


class ValidationFailedError(Exception):
    def __init__(self, issues: list[Issue]) -> None:
        super().__init__("validation failed")
        self.issues = issues


@dataclass(frozen=True)
class FieldView:
    id: str
    display_name: str
    type: str
    required: bool
    max_length: int | None
    suggestion: Any
    confidence: Decimal | None
    evidence: dict[str, Any] | None
    value: Any
    edited: bool
    missing: bool
    error: Issue | None


@dataclass(frozen=True)
class RevisionView:
    revision_number: int
    status: str
    created_at: datetime


@dataclass(frozen=True)
class RunInfo:
    id: uuid.UUID
    extracted_at: datetime | None
    schema_id: uuid.UUID
    schema_name: str
    schema_version_number: int


@dataclass(frozen=True)
class RerunInfo:
    status: str
    percent: int
    error_code: str | None
    error_message: str | None


@dataclass(frozen=True)
class Review:
    document_id: uuid.UUID
    title: str
    file_name: str
    # Null when no run has finished yet (never extracted, or the first extraction
    # is still going or failed).
    run: RunInfo | None
    revision: RevisionView | None
    fields: list[FieldView] = field(default_factory=list)
    rerun: RerunInfo | None = None
    can_edit: bool = False


def _role(session: Session, project_id: uuid.UUID, user_id: uuid.UUID) -> str:
    """The user's role in a live project, or ``NotFoundError``."""
    with session.begin():
        role = session.scalar(
            select(WorkspaceMembership.role)
            .join(Workspace, Workspace.id == WorkspaceMembership.workspace_id)
            .where(
                WorkspaceMembership.user_id == user_id,
                Workspace.id == project_id,
                Workspace.deleted_at.is_(None),
            )
        )
    if role is None:
        raise NotFoundError
    return role


def _runs(session: Session, project_id: uuid.UUID, document_id: uuid.UUID) -> list[ExtractionRun]:
    """Runs of the document, newest first."""
    return list(
        session.scalars(
            select(ExtractionRun)
            .join(
                DocumentVersion,
                (DocumentVersion.id == ExtractionRun.document_version_id)
                & (DocumentVersion.workspace_id == ExtractionRun.workspace_id),
            )
            .where(
                ExtractionRun.workspace_id == project_id,
                DocumentVersion.document_id == document_id,
            )
            .order_by(ExtractionRun.created_at.desc(), ExtractionRun.id.desc())
        )
    )


def _current_run(runs: list[ExtractionRun]) -> ExtractionRun | None:
    return next((r for r in runs if r.status == RunStatus.READY_FOR_REVIEW), None)


def _latest_revision(session: Session, run_id: uuid.UUID) -> ReviewRevision | None:
    return session.scalars(
        select(ReviewRevision)
        .where(ReviewRevision.run_id == run_id)
        .order_by(ReviewRevision.revision_number.desc())
        .limit(1)
    ).first()


def _build(
    session: Session,
    document: Document,
    runs: list[ExtractionRun],
    can_edit: bool,
) -> Review:
    version = session.get(DocumentVersion, runs[0].document_version_id)
    assert version is not None
    current = _current_run(runs)
    newest = runs[0]
    rerun = None
    if newest is not current and newest.status in (*UNFINISHED, RunStatus.FAILED):
        stages = session.scalars(select(RunStage).where(RunStage.run_id == newest.id)).all()
        done = sum(1 for s in stages if s.status == "completed")
        rerun = RerunInfo(
            status=newest.status,
            percent=(100 * done // len(stages)) if stages else 0,
            error_code=newest.error_code,
            error_message=newest.error_message,
        )
    if current is None:
        return Review(
            document_id=document.id,
            title=document.title,
            file_name=version.original_filename,
            run=None,
            revision=None,
            rerun=rerun,
            # No values yet; can_edit says whether the user may start (or retry) one.
            can_edit=can_edit and (rerun is None or rerun.status == RunStatus.FAILED),
        )
    file_version = session.get(DocumentVersion, current.document_version_id)
    assert file_version is not None
    schema_version = session.get(ExtractionSchemaVersion, current.schema_version_id)
    assert schema_version is not None
    schema = session.get(ExtractionSchema, schema_version.schema_id)
    assert schema is not None
    revision = _latest_revision(session, current.id)
    saved: dict[str, Any] = (revision.values.get("fields") or {}) if revision else {}
    results = {
        r.field_key: r
        for r in session.scalars(select(FieldResult).where(FieldResult.run_id == current.id))
    }
    fields: list[FieldView] = []
    for definition in schema_version.definition["fields"]:
        fid = definition["id"]
        result = results.get(fid)
        suggestion = result.value if result else None
        value = saved[fid] if fid in saved else suggestion
        issue = validation.check_value(definition, value)
        fields.append(
            FieldView(
                id=fid,
                display_name=definition["display_name"],
                type=definition["type"],
                required=bool(definition.get("required")),
                max_length=definition.get("max_length"),
                suggestion=suggestion,
                confidence=result.confidence if result else None,
                evidence=validation.normalize_evidence(result.evidence) if result else None,
                value=value,
                edited=value != suggestion,
                missing=validation.is_missing(value),
                error=Issue(fid, issue.code, issue.message) if issue else None,
            )
        )
    return Review(
        document_id=document.id,
        title=document.title,
        file_name=file_version.original_filename,
        run=RunInfo(
            id=current.id,
            extracted_at=current.completed_at,
            schema_id=schema.id,
            schema_name=schema.name,
            schema_version_number=schema_version.version_number,
        ),
        revision=RevisionView(revision.revision_number, revision.status, revision.created_at)
        if revision
        else None,
        fields=fields,
        rerun=rerun,
        # Read-only while a re-run is in progress; viewers never edit.
        can_edit=can_edit and (rerun is None or rerun.status == RunStatus.FAILED),
    )


def _load_document(session: Session, project_id: uuid.UUID, document_id: uuid.UUID) -> Document:
    document = session.scalars(
        select(Document).where(Document.id == document_id, Document.workspace_id == project_id)
    ).first()
    if document is None:
        raise NotFoundError
    return document


def _latest_ready_version(
    session: Session, project_id: uuid.UUID, document_id: uuid.UUID
) -> DocumentVersion | None:
    return session.scalars(
        select(DocumentVersion)
        .where(
            DocumentVersion.workspace_id == project_id,
            DocumentVersion.document_id == document_id,
            DocumentVersion.status == "ready",
        )
        .order_by(DocumentVersion.version_number.desc())
        .limit(1)
    ).first()


def get_review(
    session: Session, user_id: uuid.UUID, project_id: uuid.UUID, document_id: uuid.UUID
) -> Review:
    """The document's current values. A ready document that was never extracted
    has ``run=None``, so the page can show the PDF and offer to start one."""
    role = _role(session, project_id, user_id)
    with session.begin():
        document = _load_document(session, project_id, document_id)
        runs = _runs(session, project_id, document_id)
        if runs:
            return _build(session, document, runs, role in REVIEW_ROLES)
        version = _latest_ready_version(session, project_id, document_id)
        if version is None:
            raise NotFoundError
        return Review(
            document_id=document.id,
            title=document.title,
            file_name=version.original_filename,
            run=None,
            revision=None,
            can_edit=role in REVIEW_ROLES,
        )


def current_file_version(
    session: Session, user_id: uuid.UUID, project_id: uuid.UUID, document_id: uuid.UUID
) -> uuid.UUID:
    """The document version the current run (or else the newest run) read. With
    no runs yet, the latest ready version."""
    _role(session, project_id, user_id)
    with session.begin():
        _load_document(session, project_id, document_id)
        runs = _runs(session, project_id, document_id)
        if runs:
            return (_current_run(runs) or runs[0]).document_version_id
        version = _latest_ready_version(session, project_id, document_id)
        if version is None:
            raise NotFoundError
        return version.id


def _audit(
    session: Session, run: ExtractionRun, user_id: uuid.UUID, action: str, details: dict[str, Any]
) -> None:
    session.add(
        AuditEvent(
            workspace_id=run.workspace_id,
            actor_user_id=user_id,
            action=action,
            target_type="extraction_run",
            target_id=run.id,
            details=details,
        )
    )


def write_revision(
    session: Session,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    *,
    status: str,
    run_id: uuid.UUID,
    base_revision_number: int,
    values: dict[str, Any],
) -> Review:
    """Append a ``draft`` or ``approved`` revision. Saving never approves."""
    role = _role(session, project_id, user_id)
    if role not in REVIEW_ROLES:
        raise NotFoundError
    try:
        with session.begin():
            document = _load_document(session, project_id, document_id)
            # The row lock serializes concurrent saves of one document.
            session.execute(
                select(Document.id).where(Document.id == document_id).with_for_update()
            ).all()
            runs = _runs(session, project_id, document_id)
            current = _current_run(runs)
            if current is None or current.id != run_id:
                if not any(r.id == run_id for r in runs):
                    raise NotFoundError
                raise RunReplacedError
            latest = _latest_revision(session, current.id)
            latest_number = latest.revision_number if latest else 0
            if base_revision_number != latest_number:
                raise StaleRevisionError
            schema_version = session.get(ExtractionSchemaVersion, current.schema_version_id)
            assert schema_version is not None
            definitions = {f["id"]: f for f in schema_version.definition["fields"]}
            issues: list[Issue] = []
            for fid in values:
                if fid not in definitions:
                    issues.append(Issue(fid, "unknown_field", "This field is not in the schema."))
            for fid, definition in definitions.items():
                if fid not in values:
                    continue
                check = (
                    validation.check_approvable if status == "approved" else validation.check_length
                )
                issue = check(definition, values[fid])
                if issue:
                    issues.append(Issue(fid, issue.code, issue.message))
            if status == "approved":
                # Approval looks at the whole document, including untouched fields.
                merged = {**_effective_values(session, current, latest), **values}
                for fid, definition in definitions.items():
                    if fid in values:
                        continue
                    issue = validation.check_approvable(definition, merged.get(fid))
                    if issue:
                        issues.append(Issue(fid, issue.code, issue.message))
            if issues:
                raise ValidationFailedError(issues)
            session.add(
                ReviewRevision(
                    workspace_id=project_id,
                    run_id=current.id,
                    revision_number=latest_number + 1,
                    status=status,
                    values={"format_version": VALUES_FORMAT_VERSION, "fields": values},
                    reviewer_id=user_id,
                )
            )
            _audit(
                session,
                current,
                user_id,
                "review.approved" if status == "approved" else "review.draft_saved",
                {"revision_number": latest_number + 1, "document_id": str(document_id)},
            )
            session.flush()
    except IntegrityError:
        # A concurrent writer took the same revision number.
        raise StaleRevisionError from None
    return get_review(session, user_id, project_id, document.id)


def _effective_values(
    session: Session, run: ExtractionRun, revision: ReviewRevision | None
) -> dict[str, Any]:
    saved: dict[str, Any] = (revision.values.get("fields") or {}) if revision else {}
    out = {
        r.field_key: r.value
        for r in session.scalars(select(FieldResult).where(FieldResult.run_id == run.id))
    }
    out.update(saved)
    return out


def start_rerun(
    session: Session,
    send: Sender,
    settings: Settings,
    user_id: uuid.UUID,
    project_id: uuid.UUID,
    document_id: uuid.UUID,
    schema_id: uuid.UUID | None,
) -> Review:
    """Queue a new run with the latest version of the schema (the current one by default).

    The previous values stay current until it finishes.
    """
    role = _role(session, project_id, user_id)
    if role not in REVIEW_ROLES:
        raise NotFoundError
    with session.begin():
        _load_document(session, project_id, document_id)
        runs = _runs(session, project_id, document_id)
        if runs and runs[0].status in UNFINISHED:
            raise RerunInProgressError
        if schema_id is None:
            if not runs:
                raise SchemaRequiredError
            old = session.get(ExtractionSchemaVersion, runs[0].schema_version_id)
            assert old is not None
            schema_id = old.schema_id
        schema_version_id = session.scalar(
            select(ExtractionSchemaVersion.id)
            .where(
                ExtractionSchemaVersion.workspace_id == project_id,
                ExtractionSchemaVersion.schema_id == schema_id,
            )
            .order_by(ExtractionSchemaVersion.version_number.desc())
            .limit(1)
        )
        ready = _latest_ready_version(session, project_id, document_id)
    if schema_version_id is None:
        raise NotFoundError
    if ready is None:
        raise NoReadyVersionError
    version_id = ready.id
    try:
        created = jobs.create_run(
            session,
            workspace_id=project_id,
            document_version_id=version_id,
            schema_version_id=schema_version_id,
            requested_by_id=user_id,
        )
    except jobs.ReferenceNotFoundError:
        raise NotFoundError from None
    jobs.dispatch_runs(session, settings, send, run_ids=[created.run.id])
    return get_review(session, user_id, project_id, document_id)
