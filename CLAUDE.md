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
- An **extraction schema** is a project's template of fields to extract (for
  example "Invoice" or "Contract"). Documents have no type and aren't linked to
  a schema: whoever starts an extraction picks a schema version, and the
  `ExtractionRun` records the exact `document_version_id` and
  `schema_version_id` it used. One document can be run against several schemas.
- **Identity is a server-generated UUID, never something users type.** This
  includes items inside JSON, such as the `id` of each field in a schema
  version's `definition`. Clients send the `id` back for existing items and
  leave it out for new ones; the server assigns new ids and refuses ids that
  aren't in the version being edited. Names users see (display names) can
  change and don't have to be unique.

## Authentication status

**Authentication is not built yet** (DVB-39, GitHub issue #7).

- New endpoints get the acting user from `get_current_user_id` in
  `backend/app/auth.py` (see `CurrentUser` in `projects/api.py`). Until DVB-39
  it answers `401` for every request. Tests sign in with
  `app.dependency_overrides`.
- The upload and run endpoints still take a client-supplied `user_id` as a
  stopgap. **Do not copy that pattern.** Never take the user, role or workspace
  membership from the request body or query string.
- To use the app locally, developers temporarily change `get_current_user_id`
  to return a fixed dev user id (that user must exist in `users`). **Never
  commit that change.** Check `git status` for `backend/app/auth.py` before
  committing.
- Run the backend tests with that change set aside
  (`git stash push -- backend/app/auth.py`, then `git stash pop`). Otherwise
  the access tests fail: they expect `401` for anonymous requests.

_Update this section when DVB-39 merges._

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
- **Text limits are enforced in three places:** the input's `maxLength`, the
  frontend's checks before saving, and the server, which answers
  `422 validation_failed` with a `too_long` error on that field. The README
  lists the limits.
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
- After switching to a branch with a new migration, run
  `uv run alembic upgrade head` on your local database. Before switching back
  to a branch without it, run `uv run alembic downgrade <that branch's head>`.
- JSON stored in the database (such as schema definitions) is part of the data
  model. While the branch that introduced a JSON shape is unmerged, fix local
  rows by hand when the shape changes. Once it has merged, a change needs a
  data migration or a new `format_version`.

## Frontend

Stack: React 19, TypeScript, Vite, Vitest with Testing Library, oxlint, pnpm.
The standard libraries are **MUI** (`@mui/material`, `@mui/icons-material`),
**MUI X DataGrid** (`@mui/x-data-grid`, the free MIT tier) for tabular data,
**MUI X Date Pickers** (`@mui/x-date-pickers` with `dayjs`, also the free tier)
for dates, **`react-router`** and **TanStack Query**. Don't add alternatives.

- API calls live in typed `api.ts` modules and query hooks in `queries.ts`, one
  folder per feature (`src/projects/`, `src/documents/`), separate from components.
- **Long text** uses a multi-line `TextField` (`multiline`, `minRows={3}`) with
  `maxLength` and a counter (`12/500`) as its helper text. An error message
  replaces the counter. See the instructions box in `src/schemas/SchemaForm.tsx`.
- **Tests of a save that navigates** (for example to the new record's page)
  must mock the request that page makes and wait for it to render. Don't rely
  on the test finishing before the navigation.
- **Before investigating a visual bug, do a full reload.** Vite's hot reload
  keeps component state when an edit moves components around, which can leave
  MUI fields drawn wrongly (for example the border running through a floating
  label).
- To check the UI visually, drive headless Chrome through the DevTools
  protocol and take screenshots. Turn on `Emulation.setFocusEmulationEnabled`
  and click with `Input.dispatchMouseEvent`: calling `element.focus()` alone
  doesn't show focus styles in headless Chrome.
- oxlint's `only-export-components` rule fails the lint step when a file
  defines a component and also exports something else. Put components in their
  own files.

### DataGrid

The document grid (`src/documents/DocumentTable.tsx`, `columns.tsx`) is the
reference implementation.

- **Keep the server in charge.** Use `sortingMode`, `filterMode` and
  `paginationMode` set to `"server"`, and keep sort, filter and page size in the
  URL.
- **Memoize model props** such as `sortModel`. A new array on every render
  looks like a change to the grid and sends it back to the first page.
- **Cursor paging:** pass `rowCount={-1}` with `paginationMeta={{ hasNextPage }}`
  while there are more pages, and the real total (`page * pageSize + rows`) on
  the last page: with `-1` alone, "next page" stays enabled in the browser
  (likely React StrictMode in dev) even though jsdom tests show it disabled. Keep a stack of
  cursors, and use `placeholderData: keepPreviousData` in the query, so the grid
  doesn't reset the page while the next page loads.
- **The free tier allows one filter item at a time.** Several filters at once,
  header filters and similar features need DataGrid Pro, a paid license. That
  is the user's decision, so ask; don't work around it.
- Server-side filter operators use `getApplyFilterFn: () => null`. Keep the
  grid's `filterModel` in local state, so a filter being edited (no value yet)
  stays in the panel.
- The grid drops `aria-busy`, and `GridActionsCellItem` accepts only the
  `default`, `inherit` and `primary` colors, so color the icon instead
  (`<DeleteIcon color="error" />`).
- Adding the grid made the production bundle about 540 kB larger.

**Testing the grid** (jsdom renders its rows without extra setup):

- The grid is `role="grid"`, named by its `aria-label`.
- Once a column is sorted, its header's name gains " Sort" (from the sort icon),
  so match headers with `new RegExp('^' + name)`.
- A column's menu button is labeled `"<Header> column menu"`. Its **Filter**
  item opens a `dialog` named "Show filters". A header with an active filter
  shows a "Show filters" button.

## Configuration and safety

- Settings are typed in `backend/app/config.py` and documented in
  `backend/.env.example`. Add new settings there, with bounds and safe defaults.
- Options that weaken security (for example `scanner_backend=disabled`) must be
  **refused in production** by a validator in `Settings`. Test-only features
  follow the same pattern: off by default, rejected when
  `environment == production`.
- Never commit secrets. Use `.env.example` for documented fake values.

## Local dummy data

To try the UI with volume, insert rows with SQL into a **new workspace of their
own**, never into existing ones. The CHECK constraints apply:

- A `ready` document version needs a `sha256` (64 lowercase hex characters).
- `rejection_code` must be a `RejectionCode` value from
  `backend/app/uploads/validation.py`, or the API can't show its message.
- Rows inserted this way have no objects in storage and no audit events.

## Checks

Run `make check` before opening a PR. It is what CI runs (`.github/workflows/ci.yml`):

- Backend: `ruff check`, `ruff format --check`, `mypy`, `alembic upgrade head`, `pytest`
- Frontend: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`

`make check` needs Docker for PostgreSQL. Report real results in PR descriptions.
If a check fails or you could not run it, say so; never claim it passed.

## GitHub workflows

- `claude.yml` implements an issue when it gets the `claude` label.
  `claude-plan.yml` posts a draft plan when Linear creates an issue, and again
  when it gets the `claude-plan` label. `claude-size.yml` sets a `size:` label
  when an issue gets the `claude-size` label or is run by hand. The README
  describes all three.
- The Claude GitHub App's token can't push changes under `.github/workflows/`
  (it lacks the `workflows` permission). A person has to push workflow changes.
- `issue_comment` and `issues` workflows run from the default branch, so they
  can't be tried from a PR branch. Validate them with
  `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:latest`, and test
  them after merge.

## Scope

- **Don't build settings that nothing uses yet.** A schema's "allowed values"
  were removed because no code read them and the editor couldn't say what they
  did. Add an option together with the feature that uses it.
- Data model choices that are hard to change later (identity, stored JSON
  shapes, paid libraries) are the user's to approve. Explain the trade-off and
  ask; don't decide them during implementation.

## Planning issues for a coding agent

New Linear issues get a draft plan from `claude-plan.yml` that follows this
section. A person reviews it. An issue meant for an agent should include:

- [ ] The goal and why, in terms of the existing vocabulary (workspace, not project).
- [ ] The files or modules to change, checked against the code.
- [ ] Data model changes, with the migration called out, including changes to
      stored JSON.
- [ ] Who may do it (roles) and what happens for inaccessible records.
- [ ] The error codes, pagination and audit events involved.
- [ ] Any dependency on authentication (DVB-39), with a blocked-by link, and
      what the issue needs listed in DVB-39.
- [ ] In-progress branches that touch the same files, and how to handle them.
- [ ] Acceptance criteria that can be tested, and the tests expected.
