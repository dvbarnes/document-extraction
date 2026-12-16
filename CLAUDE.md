# CLAUDE.md

Conventions for coding and planning agents. For setup, architecture and commands
read [README.md](README.md); for the data model read
[backend/app/models.py](backend/app/models.py). This file does not copy them, so
check the code if something here looks stale.

## Domain vocabulary

- **"Project" in the UI and in issues means `Workspace` in code.** Do not add a
  `Project` model or table. Extend `Workspace`.
- Every record that belongs to a customer is scoped to a workspace through a
  `workspace_id` column. Child tables use **composite foreign keys**
  (`workspace_id`, `<parent>_id`) so a child can never point at a parent in
  another workspace. Follow the existing `ForeignKeyConstraint` usage in `models.py`.
- Roles live on `WorkspaceMembership`: `owner`, `admin`, `reviewer`, `viewer`.
  Check the role in the service layer (see `UPLOAD_ROLES` and `DOWNLOAD_ROLES`
  in `backend/app/uploads/service.py`).
- Versioned records (`DocumentVersion`, `ExtractionSchemaVersion`,
  `ReviewRevision`) and `AuditEvent` are **append-only**. Add a new row with the
  next `version_number` or `revision_number` (starting at 1). Never update or
  delete the old one.

## Authentication status

**Authentication is not built yet** (issue #7; code comments call it DVB-39).
The upload and run endpoints take a client-supplied `user_id`
as a stopgap. **Do not copy that pattern.** Write new endpoints so the acting
user comes from a server-side dependency, even if it is a placeholder for now,
and never from the request body or query string. Never trust a client-supplied
role or workspace membership.

_Update this section when #7 merges._

## API conventions

- One package per feature under `backend/app/` (for example `uploads/`, `jobs/`)
  with an `api.py` router (HTTP only) and a `service.py` (business rules, database
  work). Register routers in `main.py`.
- Errors use the body `{"code": "<machine_code>", "message": "<human text>"}`.
  Declare error responses on the route (`responses=`). See `uploads/api.py`.
- **New endpoints return 404, not 403, for records the user cannot access**, so
  existence is not leaked (decided 2026-12-15). Older endpoints that return 403
  keep doing so until changed deliberately.
- List endpoints are paginated and return `{"items": [...], "next_cursor": <string|null>}`.
  Use an opaque cursor, not page numbers.
- **Every write creates an `AuditEvent`** in the same transaction (see `_audit`
  in `uploads/service.py`). Use `actor_user_id=None` for system actions.
- Long work runs in Celery jobs; PostgreSQL holds the authoritative state and
  Redis is only the transport (see the README).

## Database and migrations

- Primary keys are UUIDs. Timestamps are `timestamptz`.
- Use `CHECK` constraints on text columns instead of database enums (see
  `_in_values` and `MEMBERSHIP_ROLES` in `models.py`). Give constraints names.
- Migrations live in `backend/migrations/versions/` and are named
  `YYYY_MM_DD_HHMM-<revision>_<slug>.py`. Create them with Alembic, review the
  generated SQL, and keep one linear history. Models and migrations change
  together.

## Frontend

Current stack: React 19, TypeScript, Vite, Vitest, oxlint, pnpm. There is no UI
library, router or data-fetching library yet. Issue #26 will make MUI,
`react-router` and TanStack Query the standard. Until it merges, do not add a
competing one.

_Update this section when #26 merges._

## Configuration and safety

- Settings are typed in `backend/app/config.py` and documented in
  `backend/.env.example`. Add new settings there, with bounds and safe defaults.
- Options that weaken security (for example `scanner_backend=disabled`) must be
  **refused in production** by a validator in `Settings`. Test-only features
  follow the same pattern: off by default, rejected when
  `environment == production`.
- Never commit secrets. Use `.env.example` for documented fake values.

## Checks

Run `make check` before opening a PR. It is what CI runs (`.github/workflows/ci.yml`):

- Backend: `ruff check`, `ruff format --check`, `mypy`, `alembic upgrade head`, `pytest`
- Frontend: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`

`make check` needs Docker for PostgreSQL. Report real results in PR descriptions.
If a check fails or you could not run it, say so; never claim it passed.

## Planning issues for a coding agent

An issue meant for an agent should include:

- [ ] The goal and why, in terms of the existing vocabulary (workspace, not project).
- [ ] The files or modules to change, checked against the code.
- [ ] Data model changes, with the migration called out.
- [ ] Who may do it (roles) and what happens for inaccessible records.
- [ ] The error codes, pagination and audit events involved.
- [ ] Any dependency on authentication (#7) or the frontend stack (#26).
- [ ] Acceptance criteria that can be tested, and the tests expected.
