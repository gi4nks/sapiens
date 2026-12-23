.PHONY: help check type-check build dev start worker mcp test test-integration test-backup \
	db-migrate db-preflight db-bootstrap db-migrations \
	docker-up docker-ps docker-logs \
	version release-dry release release-patch release-minor release-major

VERSION := $(shell node -p "require('./package.json').version")

help:
	@echo "Sapiens v$(VERSION) — Available targets:"
	@echo "  make version           Print current Semantic Version"
	@echo "  make check             Run type-check + build + test"
	@echo "  make type-check        Run tsc --noEmit"
	@echo "  make build             Compile TypeScript to dist/"
	@echo "  make dev               Run API in watch mode"
	@echo "  make start             Start compiled API server"
	@echo "  make worker            Start document/embedding worker"
	@echo "  make mcp               Start stdio MCP server"
	@echo "  make test              Run Vitest unit suite"
	@echo "  make test-integration  Run PostgreSQL integration suite"
	@echo "  make test-backup       Run backup receiver test"
	@echo "  make db-migrate        Build and apply pending SQL migrations"
	@echo "  make db-preflight      Build and verify config + schema readiness"
	@echo "  make db-migrations     List migration files and REQUIRED_SCHEMA_VERSION"
	@echo "  make db-bootstrap      Run deploy/bootstrap-app-database.sh"
	@echo "  make docker-up         Build and start containers (preserves volumes)"
	@echo "  make docker-ps         Show Docker Compose service status"
	@echo "  make docker-logs       Tail Docker Compose logs"
	@echo "  make release-dry       Preview SemVer bump and CHANGELOG diff"
	@echo "  make release           Auto SemVer bump, commit & tag"
	@echo "  make release-patch     Patch SemVer bump, commit & tag"
	@echo "  make release-minor     Minor SemVer bump, commit & tag"
	@echo "  make release-major     Major SemVer bump, commit & tag"

check: type-check build test

type-check:
	npm run type-check

build:
	npm run build

dev:
	npm run dev

start: build
	npm start

worker: build
	npm run worker

mcp: build
	npm run mcp

test:
	npm test

test-integration:
	npm run test:integration

test-backup:
	npm run test:backup

db-migrate: build
	npm run migrate

db-preflight: build
	npm run preflight

db-migrations:
	@grep 'REQUIRED_SCHEMA_VERSION' src/migrations.ts
	@ls -1 migrations/*.sql | tail -n 10

db-bootstrap:
	./deploy/bootstrap-app-database.sh

docker-up:
	docker compose up -d --build

docker-ps:
	docker compose ps

docker-logs:
	docker compose logs -f --tail=100

version:
	@echo "$(VERSION)"

release-dry:
	npm run release:dry

release: check
	npm run release

release-patch: check
	npx --yes commit-and-tag-version --release-as patch

release-minor: check
	npm run release:minor

release-major: check
	npm run release:major
