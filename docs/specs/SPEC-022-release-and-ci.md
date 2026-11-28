# SPEC-022 — Release, Semantic Versioning, and CI

**Status:** Implemented · 2026-11-28

## Semantic Versioning

- **Package state:** `version` in `package.json` tracks the canonical SemVer release (`1.0.0`), with `private: true` (distributed via Git tags, GitHub Releases, and Docker builds rather than the public npm registry).
- **Conventional Commits:** commit messages follow Conventional Commits (`feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `test:`, `build:`, `ci:`, `chore:`, `revert:`, or `!` / `BREAKING CHANGE:` for major bumps).
- **Tooling:** `.versionrc.json` configures `commit-and-tag-version` changelog sections and GitHub comparison/commit/issue URLs (`https://github.com/gi4nks/sapiens`).
- **Scripts:** `npm run release:dry`, `npm run release`, `npm run release:minor`, `npm run release:major`, and `postrelease` (`git push --follow-tags origin main`).

## GitHub Actions CI (`.github/workflows/ci.yml`)

Triggered on every `push` and `pull_request`:
1. **`verify` job** (`ubuntu-latest`, Node 22): `npm ci`, `npm run type-check`, `npm run build`, `npm test`, `npm run test:backup`.
2. **`postgres-integration` job** (`node:22-bookworm` + `pgvector/pgvector:pg17-bookworm` service): `npm ci`, `npm run build`, `npm run test:integration`.

## GitHub Release Workflow (`.github/workflows/release.yml`)

Triggered on tags matching `v[0-9]*.[0-9]*.[0-9]*` or manual `workflow_dispatch` (`auto` / `patch` / `minor` / `major` on `main`):
1. Runs `npm ci`, `npm run type-check`, `npm run build`, `npm test`, and `npm run test:backup`.
2. On tag push: verifies `GITHUB_REF_NAME` equals `v<package.json version>`.
3. On `workflow_dispatch`: runs `commit-and-tag-version`, updates `CHANGELOG.md`, tags `vX.Y.Z`, and pushes `main` + tag.
4. Packs the distribution tarball (`npm pack --silent`) and SHA-256 checksum (`.sha256`) and creates/updates the GitHub Release (`Sapiens vX.Y.Z`) with generated release notes.

## Multi-Remote Branch Hygiene

- **Public branch (`github-main` → `github/main` + `vX.Y.Z`):** contains only public-safe code, workflows, and documentation, with no internal CI/host references.
- **Internal branch (`main` → `origin/main`):** layers `.gitea/workflows/ci.yml` on top of the clean release commit so internal CI remains functional without leaking internal configuration to GitHub.
