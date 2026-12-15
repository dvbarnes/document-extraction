# Local equivalents of the CI jobs in .github/workflows/ci.yml.
#
#   make check            run every backend and frontend check
#   make check-backend    backend only (starts PostgreSQL if needed)
#   make check-frontend   frontend only

.PHONY: check check-backend check-frontend services

check: check-backend check-frontend

services:
	docker compose up -d --wait postgres

check-backend: services
	@test -f backend/.env || cp backend/.env.example backend/.env
	cd backend && uv sync --locked
	cd backend && uv run ruff check .
	cd backend && uv run ruff format --check .
	cd backend && uv run mypy
	cd backend && uv run alembic upgrade head
	cd backend && uv run pytest

check-frontend:
	cd frontend && pnpm install --frozen-lockfile
	cd frontend && pnpm lint
	cd frontend && pnpm typecheck
	cd frontend && pnpm test
	cd frontend && pnpm build
