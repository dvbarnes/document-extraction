# Document Extraction

Upload PDFs, extract structured fields with a versioned schema, and review the
results side by side with the source document.

| Part | Stack | Directory |
| --- | --- | --- |
| Web app | React 19, TypeScript, Vite | [`frontend/`](frontend/) |
| API | Python 3.13, FastAPI, SQLAlchemy 2, Alembic | [`backend/`](backend/) |
| Database | PostgreSQL 17 | [`docker-compose.yml`](docker-compose.yml) |
| File storage | Private S3-compatible bucket (RustFS locally) | [`docker-compose.yml`](docker-compose.yml) |

## Prerequisites

- Docker, with Docker Compose
- [uv](https://docs.astral.sh/uv/) 0.10 or later. It installs Python 3.13 itself if needed.
- Node.js 22 or later, and pnpm 11 (`corepack enable` sets up the pinned version)

## Run it locally

From the repository root:

```sh
make dev
```

This starts PostgreSQL and object storage, installs dependencies, runs
migrations, then runs the API and web app together. Open
http://localhost:5173 for the app and http://localhost:8000/docs for the API.
Press Ctrl+C to stop the API and web app. `make down` stops the containers.
Run `make help` for the other commands.

To run the steps by hand instead, use three terminals:

```sh
# 1. PostgreSQL and object storage
docker compose up -d --wait postgres object-storage
docker compose up object-storage-setup   # creates the private bucket, then exits

# 2. API on http://localhost:8000
cd backend
cp .env.example .env
uv sync
uv run alembic upgrade head
uv run uvicorn --factory app.main:create_app --reload --port 8000

# 3. Web app on http://localhost:5173
cd frontend
pnpm install
pnpm dev
```

The web app shows whether the API is ready. The Vite dev server forwards
`/api` requests to the API.

To stop the services, run `docker compose down`. Your data stays in Docker
volumes. Add `-v` to delete it as well.

## Health checks

| Endpoint | Meaning |
| --- | --- |
| `GET /api/health/live` | The API process is running. Never touches dependencies. |
| `GET /api/health/ready` | The API can serve requests. Returns 200 when PostgreSQL answers. Returns 503 when it does not. |

The readiness response names each check and reports it as `ok` or
`unavailable`. It never includes error messages, hostnames or credentials:

```json
{"status": "unavailable", "checks": {"database": "unavailable"}}
```

## Configuration

The API reads its settings from environment variables, or from `backend/.env`.
[`backend/.env.example`](backend/.env.example) lists every variable, with safe
values for local development. Settings are validated at startup by
[`app/config.py`](backend/app/config.py): a missing or invalid value stops the
API with a message that names the setting.

| Variable | Required | Description |
| --- | --- | --- |
| `ENVIRONMENT` | no | `development` (default), `test` or `production` |
| `DATABASE_URL` | yes | PostgreSQL URL. Must use the `postgresql+psycopg://` scheme. |
| `DATABASE_POOL_SIZE` | no | Connections per API process, 1–100. Default 5. |
| `DATABASE_CONNECT_TIMEOUT_SECONDS` | no | 1–60. Default 5. |
| `S3_ENDPOINT_URL` | no | S3-compatible endpoint. Leave unset for AWS S3. |
| `S3_REGION` | no | Default `us-east-1`. |
| `S3_BUCKET` | yes | The private bucket that holds PDFs. |
| `S3_ACCESS_KEY_ID` | yes | Object storage credentials. |
| `S3_SECRET_ACCESS_KEY` | yes | Object storage credentials. |
| `CORS_ALLOWED_ORIGINS` | no | JSON list of browser origins. Default `["http://localhost:5173"]`. |
| `TEST_DATABASE_URL` | tests only | A disposable database. The test suite drops and recreates its schema. |

The web app needs no configuration for local development. See
[`frontend/.env.example`](frontend/.env.example) for the optional settings.

## Checks

These are the same checks that CI runs ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).
To run all of them with one command, use `make check`. It starts PostgreSQL if
needed. `make check-backend` and `make check-frontend` run one side only.

Or run them step by step:

```sh
# Backend. Database tests need PostgreSQL running and TEST_DATABASE_URL set.
# Docker Compose creates the docex_test database the first time it starts.
cd backend
uv run ruff check . && uv run ruff format --check .
uv run mypy
uv run pytest

# Frontend
cd frontend
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## Database

### Data model

Every table except `users` belongs to a workspace.

| Table | Holds |
| --- | --- |
| `workspaces` | Tenants. Each has a unique slug. |
| `users` | People. Email is unique, ignoring case. `auth_subject` will hold the authentication provider's ID. |
| `workspace_memberships` | A user's role in a workspace: `owner`, `admin`, `reviewer` or `viewer`. |
| `documents` | A logical document. |
| `document_versions` | One uploaded file: its object storage key, size, SHA-256 and content type. |
| `extraction_schemas` | A named set of fields to extract. |
| `extraction_schema_versions` | An immutable snapshot of a schema's field definitions, as JSON. |
| `extraction_runs` | One extraction of a document version with a schema version. Status is `queued`, `running`, `succeeded`, `failed` or `canceled`. |
| `field_results` | The extracted value, confidence and source evidence for one field in one run. |
| `review_revisions` | Append-only snapshots of a reviewer's corrected values. Status is `draft` or `approved`. |
| `audit_events` | Append-only record of who did what to which record. |

### Design decisions

- **Workspace isolation in the database.** A child row refers to its parent
  through a composite foreign key, `(workspace_id, parent_id)`. PostgreSQL
  rejects a run that points at a document version from another workspace,
  even if application code has a bug.
- **No file bytes in the database.** PDFs go to a private object storage
  bucket. `document_versions.object_key` records where each one is.
- **Versions are new rows.** Document versions, schema versions and review
  revisions are never updated in place. Each parent numbers its versions from 1.
- **Timestamps are `timestamptz`** and are set by PostgreSQL with `now()`.
- **IDs are UUIDs** generated by PostgreSQL with `gen_random_uuid()`.
- **Status values use CHECK constraints** rather than PostgreSQL ENUM types,
  so adding a value takes a simple migration.
- **Related writes share one transaction.** Group them in
  `with session.begin():`. If any write fails, none of them persist.
  `tests/test_persistence.py` checks this.

### Migrations

```sh
cd backend
uv run alembic upgrade head                                  # apply all migrations
uv run alembic revision --autogenerate -m "describe change"  # after changing app/models.py
uv run alembic downgrade -1                                  # undo the last migration
```

Review autogenerated migrations before you commit them. The test
`test_models_match_migrations` fails when the models and migrations disagree.

## Not decided yet

These choices are left to later work:

- **Authentication provider.** `users.auth_subject` is ready for one
  (see DVB-39).
- **Deployment host.** Nothing here assumes one. The API reads all of its
  configuration from environment variables.
- **Object storage.** Production can use any S3-compatible service. Locally
  this uses RustFS, because MinIO's container images are no longer published
  on Docker Hub. Upload and download code comes in DVB-36.
