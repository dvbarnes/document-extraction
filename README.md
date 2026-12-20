# Document Extraction

Upload PDFs, extract structured fields with a versioned schema, and review the
results side by side with the source document.

| Part | Stack | Directory |
| --- | --- | --- |
| Web app | React 19, TypeScript, Vite | [`frontend/`](frontend/) |
| API | Python 3.13, FastAPI, SQLAlchemy 2, Alembic | [`backend/`](backend/) |
| Background jobs | Celery workers, Redis broker | [`backend/app/jobs/`](backend/app/jobs/) |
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

This starts PostgreSQL, Redis and object storage, installs dependencies, runs
migrations, then runs the API, a background worker and the web app together. Open
http://localhost:5173 for the app and http://localhost:8000/docs for the API.
Press Ctrl+C to stop the API and web app. `make down` stops the containers.
Run `make help` for the other commands.

To run the steps by hand instead, use four terminals:

```sh
# 1. PostgreSQL, Redis and object storage
docker compose up -d --wait postgres redis object-storage
docker compose up object-storage-setup   # creates the private bucket and its CORS rules, then exits

# 2. API on http://localhost:8000
cd backend
cp .env.example .env
uv sync
uv run alembic upgrade head
uv run uvicorn --factory app.main:create_app --reload --port 8000

# 3. Background worker (and recovery scheduler)
cd backend
uv run celery -A app.jobs.celery_app worker --beat --loglevel=INFO

# 4. Web app on http://localhost:5173
cd frontend
pnpm install
pnpm dev
```

The Vite dev server forwards `/api` requests to the API.

To stop the services, run `docker compose down`. Your data stays in Docker
volumes. Add `-v` to delete it as well.

## Test a pull request in GitHub Codespaces

Reviewers can run any PR in the browser without installing anything locally and
without a separate preview deployment. The setup is in
[`.devcontainer/`](.devcontainer/).

1. **Open a Codespace on the PR.** On the PR page choose **Code**, then
   **Codespaces**, then **Create codespace on <branch>**. Or from a terminal:
   `gh codespace create --repo dvbarnes/document-extraction --branch <pr-branch>`.
   The first build installs Docker-in-Docker, Node.js 22, pnpm and uv, which
   takes a few minutes.
2. **Start the app.** In the Codespace terminal run `make dev`. It starts
   PostgreSQL, Redis and object storage, installs dependencies, runs migrations,
   then starts the API, worker and web app.
3. **Open it.** Open the **Ports** tab and click the globe icon next to port
   5173 (**Web app**). Port 8000 serves the API docs at `/docs`. Ports are
   private to you by default. Leave them private. The web app proxies `/api` to
   the API, so only 5173 is needed.
4. **Test updates after review.** Stop `make dev` with Ctrl+C, then run
   `git pull`, and run `make dev` again. Dependencies and migrations are
   reapplied. If `.devcontainer/` itself changed, run **Codespaces: Rebuild
   Container** from the command palette.
5. **Finish.** Ctrl+C stops the app and `make down` stops the containers.
   Stop the Codespace from the **Codespaces** page on GitHub or with
   `gh codespace stop`. Delete it with `gh codespace delete` once the PR is
   merged; stopped Codespaces still use storage and are deleted automatically
   after a period of inactivity.

**Configuration.** No secrets are needed. `make dev` copies
`backend/.env.example`, whose values are local-only defaults for the containers
it starts. There are no external service prerequisites. You need a GitHub
account with Codespaces access to the repository.

**Cost.** Codespaces use your GitHub plan's free monthly core-hours and storage.
Beyond that, usage may be charged, depending on your account or organization's
settings and spending limit. Stop or delete Codespaces you are not using.

## Claude workflows

Three GitHub Actions workflows run Claude Code on Linear issues. Linear syncs each
issue to a GitHub issue, and comments on the GitHub issue show up in the Linear
issue's thread.

- **Plan** ([`claude-plan.yml`](.github/workflows/claude-plan.yml)). When a
  Linear issue is created, Claude reads the code, branches and open PRs and
  posts a first-draft plan as a comment headed `## Draft plan for DVB-NNN`. It
  can't change the repository: the job has read-only access to contents and
  Claude has no edit tools. It runs only for issues opened by the repository's
  owner, members or collaborators. To plan again, add the `claude-plan` label
  to the GitHub issue. Each run posts a new comment, and the label is removed
  afterwards so it can be added again.
- **Implement** ([`claude.yml`](.github/workflows/claude.yml)). Add the
  `claude` label to the GitHub issue. Claude implements the issue, runs
  `make check` and opens a pull request. It can't open a pull request for
  changes under `.github/workflows/`: the workflow's token can't push them, so
  a person has to implement and push those.
- **Size** ([`claude-size.yml`](.github/workflows/claude-size.yml)). Add the
  `claude-size` label to the GitHub issue, or run the workflow from the Actions
  tab with the issue number. Claude reads the issue, any draft plan and the
  code, and returns small, medium or large. The workflow, not Claude, then sets
  one `size: small`, `size: medium` or `size: large` label (removing any other
  `size:` label) and posts the reasoning as a comment headed `## Size:`. Linear
  shows the label through its GitHub sync. Claude has read-only access, and an
  invalid answer changes nothing. Like the plan workflow, it only sizes issues
  opened by the owner, members or collaborators, and it removes the
  `claude-size` label afterwards so it can be added again.

Adding these labels needs triage access or higher, and running a workflow by
hand needs write access. All three workflows need the `CLAUDE_CODE_OAUTH_TOKEN`
repository secret.

## Projects

A project is a workspace. The web app lists the projects the signed-in user
belongs to at `/projects` and opens one at `/projects/:id`. The server decides
who the caller is; the API never accepts a `user_id` or `workspace_id` from the
client. Until authentication (DVB-39) lands, `app/auth.py` answers `401` to every
request, so these endpoints are closed.

| Endpoint | Behavior |
| --- | --- |
| `GET /api/projects?q&role&sort&order&limit&cursor` | `{items: [ProjectView], next_cursor}` for projects the caller belongs to. `q` matches part of the name, ignoring case (`%` and `_` are literal). `role` is comma-separated (`owner`, `admin`, `reviewer`, `viewer`); an unknown role returns `422 {detail: {code: "invalid_role", message}}`. `sort` is `created_at` (default), `name` or `updated_at`; an invalid `sort` or `order` is a `422`. `order` is `asc` or `desc`, and defaults to `asc` for `name` and `desc` otherwise. `limit` is 1–100. The cursor is tied to the sort, order and filters that made it: a bad cursor, or one used with a different query, returns `422 {detail: {code: "invalid_cursor", message}}`. |
| `POST /api/projects` with `{name, description?}` | Creates the project, an `owner` membership for the caller and a `workspace.created` audit event in one transaction. Returns `201 ProjectView`. `name` is trimmed, 1–200 characters. `description` is trimmed, up to 1000; empty becomes `null`. |
| `GET /api/projects/{id}` | `ProjectView`. Returns `404 {detail: {code: "not_found", message}}` when the project does not exist, the caller is not a member, or the ID is not a UUID. |
| `PATCH /api/projects/{id}` with `{name?, description?}` | Owners and admins. Changes only the fields sent, with the same trimming and limits as create; a null or empty `description` clears it. Writes a `workspace.updated` audit event listing the changed fields, or nothing if no value changed. Returns `200 ProjectView`. Reviewers and viewers get `403 {detail: {code: "forbidden", message}}`; missing, deleted or inaccessible projects get `404`. |
| `DELETE /api/projects/{id}` | Owner only. Marks the project deleted and writes a `workspace.deleted` audit event in one transaction. Returns `204`. A member who is not the owner gets `403 {detail: {code: "forbidden", message}}`. A missing, already deleted or inaccessible project returns the same `404` as above. |

`ProjectView` is `{id, name, description, role, created_at, updated_at}`. All
endpoints return `401` when the caller is not signed in.

**Deleting is a soft delete.** It sets `workspaces.deleted_at`. The project
disappears from every projects endpoint for every member, but its documents,
runs, audit events and stored files are kept. Nothing in the app restores a
deleted project yet, and permanent removal belongs to data retention (DVB-50).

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
| `REDIS_URL` | no | Celery broker. Default `redis://localhost:6379/0`. |
| `JOB_MAX_ATTEMPTS` | no | Tries per stage, 1–10. Default 3. See [Background jobs](#background-jobs). |
| `JOB_RETRY_BACKOFF_SECONDS` | no | Delay before the first retry; doubles each time. Default 10. |
| `JOB_RETRY_BACKOFF_MAX_SECONDS` | no | Cap on the retry delay. Default 300. |
| `JOB_TASK_TIME_LIMIT_SECONDS` | no | Soft time limit for one worker task. Hard kill is 30 s later. Default 900. |
| `JOB_LEASE_SECONDS` | no | How long a silent worker owns a run before recovery. Must exceed the task limit + 30. Default 1200. |
| `JOB_RECOVERY_INTERVAL_SECONDS` | no | How often the recovery sweep runs. Default 30. |
| `JOB_DISPATCH_GRACE_SECONDS` | no | A sent-but-unstarted run is re-sent after this long. Default 120. |
| `S3_ENDPOINT_URL` | no | S3-compatible endpoint. Leave unset for AWS S3. |
| `S3_REGION` | no | Default `us-east-1`. |
| `S3_BUCKET` | yes | The private bucket that holds PDFs. |
| `S3_ACCESS_KEY_ID` | yes | Object storage credentials. |
| `S3_SECRET_ACCESS_KEY` | yes | Object storage credentials. |
| `UPLOAD_MAX_BYTES` | no | Largest accepted PDF. Default 52428800 (50 MiB). |
| `UPLOAD_URL_EXPIRY_SECONDS` | no | How long an upload URL, and the upload itself, stays valid. Default 900. |
| `CORS_ALLOWED_ORIGINS` | no | JSON list of browser origins. Default `["http://localhost:5173"]`. |
| `TEST_DATABASE_URL` | tests only | A disposable database. The test suite drops and recreates its schema. |

The web app needs no configuration for local development. See
[`frontend/.env.example`](frontend/.env.example) for the optional settings.

## PDF uploads

Originals are stored in a **private** S3-compatible bucket; PostgreSQL keeps
only metadata (`document_versions`). The bucket has no public policy. Browsers
never see a permanent URL: they get a short-lived presigned URL.

**Flow**

1. `POST /api/document-versions` with `{workspace_id, user_id, filename, size_bytes, content_type, document_id?}`
   creates a `pending_upload` version and returns `201` with `upload_url`
   (HTTP `PUT`, send the returned `upload_headers`) and `complete_url`.
   Omit `document_id` for a new document, or pass one to add a version.
2. The client `PUT`s the file to `upload_url`. The URL is signed for one
   server-generated key, `application/pdf` and the exact declared size.
3. `POST /api/document-versions/{id}/complete` with `{workspace_id, user_id}`
   reads the stored file and runs every check. `200` means the version is
   `ready`; anything else means it was **not** ingested.
4. `GET /api/document-versions/{id}/download?workspace_id=&user_id=` returns a
   five-minute (at most) presigned URL for a `ready` version.

Extraction runs can only be created for `ready` versions (`404` otherwise).

### Project documents

The web app uses project-scoped endpoints. The signed-in user comes from the
server (`get_current_user_id`), never from the request, and the workspace is the
project in the path. A non-member, an unknown project, another workspace's
document, or a role that is too low all get `404 not_found`. Errors use
`{"detail": {"code", "message"}}`. The `/api/document-versions` endpoints above
are unchanged.

| Endpoint | Roles | Result |
| --- | --- | --- |
| `GET /api/projects/{project_id}/documents` | owner, admin, reviewer, viewer | `{"items": [...], "next_cursor": string \| null}`, one item per document with its latest version. |
| `POST /api/projects/{project_id}/documents` with `{filename, size_bytes, content_type}` | owner, admin, reviewer | `201` like the initiate call above. `complete_url` is the route below. Errors: 400, 413, 415, 503 (and 404). |
| `POST /api/projects/{project_id}/documents/{document_id}/versions/{version_id}/complete` | owner, admin, reviewer | `200` with the document item once `ready`. `409 file_missing` and `503` leave it pending (call again). `410 upload_expired`. `422` with the rejection code and safe message. |
| `DELETE /api/projects/{project_id}/documents/{document_id}` | owner, admin | `204`. Hard delete of the document and its versions, then its stored files (failures are logged). `409 document_in_use` if any version has an extraction run. Writes a `document.deleted` audit event. |

Uploading ends at `ready`; it does not start a run.

**List query parameters** (all optional): `q` (case-insensitive substring of
the title or the latest file name, 1-200 characters), `status` (comma-separated
latest-version statuses; unknown value is `422 invalid_status`), `uploaded_from`
and `uploaded_to` (inclusive ISO dates, UTC; an inverted range is
`422 invalid_date_range`), `sort` (`uploaded_at` default, `title`, `size`),
`order` (`asc` or `desc`; defaults to `desc`, and `asc` for `title`), `limit`
(1-100, default 25) and `cursor`. Cursors are opaque and tied to the sort,
order and filters they came from: a malformed cursor or one reused with a
different query is `422 invalid_cursor`. `id` is the final tie-breaker, so
paging has no duplicates or gaps. There is no total count.

**Checks** (in order): size against `UPLOAD_MAX_BYTES` and the declared size;
the file starts with `%PDF-` and parses (the filename and declared type are
never trusted); not encrypted. Files are not scanned for malware. The SHA-256
is computed from the stored bytes. Object keys are
`workspaces/{workspace_id}/documents/{document_id}/{version_id}.pdf`: the
uploaded filename is kept only as display metadata.

**Errors** use `{"detail": {"code", "message"}}`:

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_filename`, `empty_file` | Bad request. |
| 403 | `forbidden` | User is not a workspace member with a role that allows it. Upload needs `owner`, `admin` or `reviewer`; download also allows `viewer`. |
| 404 | `not_found` | Unknown version, or it belongs to another workspace. |
| 409 | `file_missing` | Completed before the file was uploaded. Stays pending; upload, then retry. |
| 409 | `not_ready` | Download of a version that is not `ready`. |
| 410 | `upload_expired` | The upload window passed. Start again. |
| 413 | `file_too_large` | Over the limit (at initiation). |
| 415 | `unsupported_media_type` | Declared type is not `application/pdf`. |
| 422 | `file_too_large`, `size_mismatch`, `not_a_pdf`, `malformed_pdf`, `encrypted_pdf_unsupported` | The file was rejected and its bytes deleted. The version is `rejected`; this is final. |
| 503 | `storage_unavailable` | Could not decide. The version stays `pending_upload`; call complete again. |

**Failure handling.** Unreachable storage is never treated as a pass. Definite failures mark the version `rejected` and delete the object (a
failed delete is logged; the object stays private and unreferenced). Versions
that are never completed become `expired` and their objects are deleted by a
Celery beat task every five minutes. Completion is idempotent. If presigning
fails at initiation, the pending row is rolled back.

**Storage: S3 API via `boto3`** (RustFS locally). Upload URLs are signed with
`Content-Length`, so storage rejects bodies of another size; the API re-checks
the stored size anyway. Use a bucket with block-public-access enabled.

**Scope.** Encrypted PDFs are rejected, never decrypted. `user_id` is explicit
(like `workspace_id` for runs) until authentication (DVB-39); the membership
check is already enforced. Files are read fully into memory for validation,
bounded by `UPLOAD_MAX_BYTES`. Audit events record initiation,
release, rejection, expiry and download.

## Extraction schemas

A schema lists the fields to extract from a document. Schemas belong to a
project. In the web app open a project and choose **Schemas**
(`/projects/:projectId/schemas`).

Endpoints under `/api/projects/{project_id}/schemas`. The user comes from
`get_current_user_id`. Every role can read. Only `owner` and `admin` can write.
Anything the caller may not access, including a write by a `reviewer` or
`viewer`, is `404 not_found`.

| Request | Result |
| --- | --- |
| `POST /` with `{name, fields}` | `201` schema with version 1. `409 schema_name_taken`. |
| `GET /?q&sort&order&limit&cursor` | `{items: [{id, name, latest_version_number, field_count, updated_at}], next_cursor}`. `q` matches part of the name, ignoring case. `sort` is `updated_at` (default), `name`, `version` or `fields`; `order` defaults to `asc` for `name` and `desc` otherwise. A cursor only works with the `q`, `sort` and `order` that produced it (`422 invalid_cursor`). |
| `GET /{schema_id}` | The schema with its latest version's fields |
| `PUT /{schema_id}` with `{base_version_number, name?, fields}` | Saves a new version. `409 version_conflict` if `base_version_number` is not the latest. Saving unchanged fields creates no version. |
| `DELETE /{schema_id}` | `204`. Permanently deletes the schema and all its versions. `409 schema_in_use` if any extraction run used one of its versions. |
| `GET /{schema_id}/versions?limit&cursor` | Versions, newest first |
| `GET /{schema_id}/versions/{n}` | One immutable version. Its `id` is the `schema_version_id` for runs. |

**Contract decisions**

- A version's `definition` (JSONB) is `{"format_version": 1, "fields": [...]}`.
  Each field has `id`, `display_name`, `instructions`, `type` and `required`,
  and a `string` field may have `max_length`. Field order is kept.
- **String length.** `max_length` is the most characters an extracted value
  may have, from 1 to 10,000. A string without one is unrestricted long text.
  The definition stores `max_length` only when it is set, and responses return
  `null` for fields without one. Other types can't have it
  (`invalid_max_length`).
- **Field `id` is a UUID owned by the server.** It is assigned when a field is
  first saved and never changes, so renaming a field or changing its settings
  keeps its identity across versions. Extraction results (`field_results.field_key`)
  and reviews refer to fields by this id. When saving, send each existing
  field's `id` back and omit it for new fields. An `id` that is not in the
  version being edited is `unknown_field_id`; the same `id` twice is
  `duplicate_field_id`. Display names don't have to be unique.
- **Initial scalar types** (to be agreed with whoever owns the extraction
  validator): `string`, `integer`, `decimal`, `boolean`, `date`. Repeating
  tables and line items are out of scope.
- A schema `name` is required, at most 50 characters, and unique in its
  project. At most 100 fields per schema. `display_name` is required (at most 50
  characters); `instructions` is optional, at most 500 characters.
- A `422` has `detail: {code: "validation_failed", message, errors: [{path, code, message}]}`
  with paths such as `fields[2].display_name`. Codes: `required`,
  `unknown_field_id`, `duplicate_field_id`, `invalid_type`, `invalid_max_length`,
  `too_long`, `too_many_fields`. Validation runs before any write,
  so a failed request writes nothing.
- An edit appends version N+1 and an audit event (`schema.created`,
  `schema.version_created`, `schema.renamed`) in one transaction, holding a row
  lock so two edits cannot take the same number. Versions are never changed,
  and a schema can only be deleted while no run has used it, so a run pinned
  to a version always sees the same definition. Deleting writes a
  `schema.deleted` audit event with the name and version count.

## Reviewing extracted values

The review page (`/projects/:projectId/documents/:documentId/review`) shows the
document's PDF (PDF.js, loaded on demand) beside editable fields. It belongs to
the document: the server resolves the **current run**, the newest run with status
`ready_for_review`. Run ids never appear in URLs or the UI. Older runs and their
revisions stay in the database as history and are not shown. The grid links a
document's file name to the page once its file has passed the upload checks,
and its title once `review_available` is true. A document that was never
extracted shows its PDF and a **Start extraction** action that asks for a schema.

Endpoints under `/api/projects/{project_id}/documents/{document_id}/review`. The
caller comes from `get_current_user_id`; inaccessible records and a viewer who
tries to write answer `404 not_found`.

| Request | Roles | Result |
| --- | --- | --- |
| `GET .../review` | owner, admin, reviewer, viewer | The current run's schema and version, fields (type, required, `max_length`), each with the original `suggestion`, `confidence`, `evidence`, current `value`, `edited`, `missing` and `error`, plus the latest `revision` and `can_edit`. `rerun` describes a newer run that is `queued`, `processing` or `failed` while the previous values stay current. `run` is `null` until a first extraction has finished; a ready document that was never extracted returns `run: null` and `rerun: null`, and `can_edit` then says whether the caller may start one. `404` when the document has no file that passed the checks. |
| `PUT .../review` with `{run_id, base_revision_number, values}` | owner, admin, reviewer | Appends a `draft` revision and returns the new state. Never approves. |
| `POST .../review/approve` with the same body | owner, admin, reviewer | Appends an `approved` revision. |
| `POST .../review/rerun` with `{schema_id?}` | owner, admin, reviewer | `202`. Queues a run with the latest version of the schema (the current one by default). A document's first extraction must send `schema_id`, else `422 schema_required`. `409 rerun_in_progress`, `409 no_ready_file`. |
| `GET .../review/file` | owner, admin, reviewer, viewer | `{url, expires_in_seconds}`: a short-lived link to the PDF the current values came from, or the latest checked file when there are none yet. |

- `values` maps every schema field id to its value (`null` for none). Strings are
  text, `integer`/`decimal` a number or numeric string, `boolean` true/false,
  `date` `YYYY-MM-DD`. Revisions store `{"format_version": 1, "fields": {...}}` in
  `review_revisions.values`; `revision_number` starts at 1.
- A save names the run and revision it was based on (`0` if none). `409
  run_replaced` means a re-run finished and replaced that run; `409
  stale_revision` means someone saved first. Neither stores anything.
- **Validation is on the server only.** A draft is refused with `422
  validation_failed` (`errors: [{path: <field id>, code, message}]`) for an
  unknown field id or `too_long`. Approval also refuses `required` and
  `invalid_type`, including fields left out of the request. `GET` reports the
  same type and length problems of the current values as `error`.
- Every write adds an audit event: `review.draft_saved`, `review.approved`,
  `extraction_run.requested` (re-run).
- A re-run replaces the visible values when it finishes. The page asks first when
  a saved draft, an approval or unsaved edits exist.

### Evidence format

`field_results.evidence` is free-form JSON; the review page reads this shape
(`format_version` 1):

```json
{"format_version": 1, "page": 2, "quote": "Acme Ltd", "source": "native",
 "bbox": {"x": 72, "y": 100, "width": 200, "height": 14},
 "page_width": 612, "page_height": 792}
```

`page` is 1-based. `bbox`, `page_width` and `page_height` are in PDF points, from
the top-left of the page at 0° rotation; the page applies zoom and rotation.
`source` is `native` or `ocr`. Without a usable `bbox` (missing, or not inside the
page) the page shows the page number and quote with "no position" and draws
nothing. The extractor that writes this shape is separate work.

The PDF is fetched by the browser from object storage with the presigned link,
so the bucket's CORS rules must allow `GET` from the web app's origin.

## Background jobs

Extraction runs asynchronously. `POST /api/extraction-runs` inserts a `queued`
run and returns `202` with a run reference immediately. A Celery worker then
moves the run through the `parsing`, `extraction` and `validation` stages.

**PostgreSQL is the source of truth.** Redis only carries "process run X"
messages. The status endpoint reads PostgreSQL and never asks the queue, so the
UI is correct even if Redis is down, flushed or holding duplicate messages.

### API

| Request | Result |
| --- | --- |
| `POST /api/extraction-runs` with `{workspace_id, document_version_id, schema_version_id}` and an optional `Idempotency-Key` header | `202 {id, status, status_url}`. Repeating the same key and body returns `200` with the original run. The same key with a different body returns `409`. Unknown document or schema version returns `404`. |
| `GET /api/extraction-runs/{id}?workspace_id=...` | Status, `current_stage`, `progress` (`completed_stages`, `total_stages`, `percent`), every stage with its attempts, and `error` (`code`, `message`) when failed. `404` for another workspace's run. |

`workspace_id` is explicit until authentication (DVB-39) can supply it.

### Run states

```
queued ──claim──▶ processing ──all stages done──▶ ready_for_review
  ▲                  │  │
  └─retry / recover──┘  └──permanent failure or attempts used up──▶ failed
```

`canceled` is allowed from `queued` and `processing` by the state table but
nothing sets it yet. `ready_for_review`, `failed` and `canceled` are final.
The table is `RUN_TRANSITIONS` in [`app/jobs/states.py`](backend/app/jobs/states.py);
every change is a conditional `UPDATE ... WHERE status = <expected>`.
The database CHECK constraint also rejects unknown values.
The earlier `running` and `succeeded` values were renamed `processing` and
`ready_for_review` by the migration.

A run in `failed` is final. Its `error.code` and `error.message` say what to do
(for example `pdf_unreadable`, or `worker_lost` after repeated crashes). Start a
new run to try again. Messages are written by the stage that failed and never
contain raw exception text.

### Guarantees

- **Idempotent retries and duplicate delivery.** A worker must win an atomic
  claim (`queued` to `processing`). Any other delivery of the same run is a
  no-op. Field results are inserted with `ON CONFLICT DO NOTHING`, and review
  revisions are never written by the job system.
- **Atomic stage completion.** A stage's output, its field results, and (for the
  last stage) the move to `ready_for_review` commit in one transaction.
- **Fencing.** Each claim gets a `claim_generation`, and each stage start bumps
  `attempts`. A worker that lost its claim (crash recovery, lease expiry) cannot
  complete or fail anything.
- **Bounded retries.** A transient failure puts the stage back to `pending` and
  the run to `queued` with `next_attempt_at` = now + backoff
  (`JOB_RETRY_BACKOFF_SECONDS` doubling, capped at `JOB_RETRY_BACKOFF_MAX_SECONDS`).
  After `JOB_MAX_ATTEMPTS` tries the run fails. Retries are driven by the
  database, not Celery's `autoretry_for`. Crash recoveries count as attempts.
- **Timeouts.** A task has a soft limit of `JOB_TASK_TIME_LIMIT_SECONDS`
  (raised in the handler and treated as a transient `stage_timeout`) and a hard
  kill 30 s later.

### Recovery

The dispatch recovery mechanism is a periodic **sweep** (`jobs.recover_runs`,
every `JOB_RECOVERY_INTERVAL_SECONDS`, scheduled by Celery beat). It needs no
extra tables. It does two things:

1. **Interrupted workers.** A `processing` run whose lease
   (`lease_expires_at`, renewed at every stage start and completion) has expired
   is put back to `queued`, or failed with `worker_lost` once its stage has used
   all attempts.
2. **Lost messages.** A `queued` run that has never been sent
   (`dispatched_at IS NULL`: the API crashed between commit and publish, or Redis
   was down), or was sent more than `JOB_DISPATCH_GRACE_SECONDS` ago and never
   picked up (message lost), is sent again. Runs waiting out a retry backoff are
   skipped until due.

The API publishes right after its commit as an optimization. If Redis is down,
the request still returns `202`, and the sweep sends the run once Redis is back.
Workers use late acknowledgement, so a killed worker's message is redelivered
too. All of these paths are safe because of the claim.

Set `JOB_DISPATCH_GRACE_SECONDS` above the longest time a healthy queue leaves a
message waiting; too low only causes harmless duplicate messages.

### Running the worker

The API and workers are separate processes built from the same `backend/`
code and configured with the same environment (`DATABASE_URL`, `REDIS_URL`, S3
settings, `JOB_*`). Deploy and scale them independently. The API never runs
tasks, and workers do not serve HTTP.

```sh
cd backend
# Workers: run as many as needed.
uv run celery -A app.jobs.celery_app worker --loglevel=INFO --concurrency=4
# Scheduler for the recovery sweep: run exactly one.
uv run celery -A app.jobs.celery_app beat --loglevel=INFO
# Local development: one process doing both.
uv run celery -A app.jobs.celery_app worker --beat --loglevel=INFO
```

Run migrations before starting new API or worker versions. The queue name is
`extraction`. If the beat process stops, normal processing continues but crash
and lost-message recovery pauses until it returns.

### Stage interface

[`app/jobs/stages.py`](backend/app/jobs/stages.py) is the contract for parsing,
extraction and validation. Each registers a handler:

```python
@register_stage("parsing")
def parse(context: StageContext) -> StageOutput: ...
```

`StageContext` carries the run, workspace, document version and schema version
ids, the attempt number, and `previous_outputs` from earlier stages. Return
`StageOutput(data=..., field_results=[...])`. Raise `TransientStageError` (will
retry) or `PermanentStageError` (will not), each with a short safe `code` and
`message`. Other exceptions are treated as transient with a generic message. A
handler can run more than once for a run, so write artifacts under keys derived
from the run id. Until handlers are registered, a run fails with the actionable
code `stage_not_implemented`. Handlers must be imported by the worker process
(for example from `app/jobs/celery_app.py`) when they are added.

## Checks

These are the same checks that CI runs ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).
To run all of them with one command, use `make check`. It starts PostgreSQL if
needed. `make check-backend` and `make check-frontend` run one side only.

Or run them step by step:

```sh
# Backend. Database tests need PostgreSQL running (Redis is not needed) and TEST_DATABASE_URL set.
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
| `document_versions` | One uploaded file: its object storage key, size, SHA-256 and content type, plus its upload `status` (`pending_upload`, `ready`, `rejected`, `expired`). See [PDF uploads](#pdf-uploads). |
| `extraction_schemas` | A named set of fields to extract. |
| `extraction_schema_versions` | An immutable snapshot of a schema's field definitions, as JSON. |
| `extraction_runs` | One extraction of a document version with a schema version. Status is `queued`, `processing`, `ready_for_review`, `failed` or `canceled`, plus job bookkeeping (lease, retry time, safe error code and message). |
| `run_stages` | Progress of one run: `parsing`, `extraction` and `validation`, each `pending`, `processing`, `completed` or `failed`, with attempt count and small JSON output for the next stage. |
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
  on Docker Hub.
