# Common tasks. Run `make help` for the list.

.PHONY: help dev setup services api web down db-shell check check-backend check-frontend

help:
	@echo "make dev             start everything: database, storage, API and web app (Ctrl+C stops)"
	@echo "make setup           install dependencies, start services, run migrations"
	@echo "make api             run only the API on http://localhost:8000"
	@echo "make web             run only the web app on http://localhost:5173"
	@echo "make down            stop the database and storage containers (data is kept)"
	@echo "make db-shell        open psql on the development database"
	@echo "make check           run every CI check (backend and frontend)"
	@echo "make check-backend   backend checks only"
	@echo "make check-frontend  frontend checks only"

# --- Running locally ------------------------------------------------------------

# Starts the API and the web app together. Ctrl+C stops both.
dev: setup
	@echo ""
	@echo "  Web app:   http://localhost:5173"
	@echo "  API docs:  http://localhost:8000/docs"
	@echo "  Press Ctrl+C to stop."
	@echo ""
	@trap 'kill $$api $$web 2>/dev/null; wait' INT TERM EXIT; \
	(cd backend && exec uv run uvicorn --factory app.main:create_app --reload --port 8000) & api=$$!; \
	(cd frontend && exec pnpm dev) & web=$$!; \
	wait

setup: services
	@test -f backend/.env || cp backend/.env.example backend/.env
	cd backend && uv sync
	cd frontend && pnpm install
	cd backend && uv run alembic upgrade head

services:
	docker compose up -d --wait postgres object-storage
	@docker compose up --exit-code-from object-storage-setup object-storage-setup > /dev/null

api: setup
	cd backend && uv run uvicorn --factory app.main:create_app --reload --port 8000

web:
	cd frontend && pnpm install && pnpm dev

down:
	docker compose down

db-shell:
	docker compose exec postgres psql -U docex -d docex

# --- Checks (same as .github/workflows/ci.yml) ---------------------------------

check: check-backend check-frontend

check-backend:
	docker compose up -d --wait postgres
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
