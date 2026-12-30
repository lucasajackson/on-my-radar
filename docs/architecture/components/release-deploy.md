# Component: M28 Release and deploy

Status: Draft · Version 0.2 · As built at `1da464c4` (2026-12-30)

## 1. Responsibility

How a change to this repository becomes something an operator can run: the Dockerfile, the GitHub Actions gate, the release workflow that publishes multi-architecture images and the Helm chart, and the chart itself. Deploying a particular instance is its operator's job; this repository publishes artefacts and never reaches a cluster.

**Depends on:** GitHub Actions, the GitHub container registry, M26 (the UI build), M25 (built first).

**Used by:** Every operator who installs OMR; another build of the product that pins this repository builds its own images from it.

**Invariants (and what enforces each):**

- CI (`.github/workflows/ci.yml`) runs on every push and pull request: `verify` (PostgreSQL 16 and a mail catcher: script tests, contract build, lint with no warnings, typecheck, format check, all tests, build, the email relay's build and runtime test, every migration twice on an empty database, `pnpm audit --prod --audit-level=high`), `open-core` (`scripts/check-open-core.mjs` and gitleaks), `phone`, `ui-serving` (nginx 1.30.5, `scripts/check-ui-serving.sh`), `server-pg18` (migration-sensitive suites on PostgreSQL 18), `chart` (`charts/check.sh`) and `kind` (the runtime image installed cold in a kind cluster with two app replicas).
- The audit gate is meant to be fixed by bumping a dependency; one advisory (`GHSA-mrhx-c7xc-m3w5`) is ignored in the root `package.json` `pnpm.auditConfig`.
- The release workflow (`.github/workflows/release.yml`) builds each architecture on a native runner and joins them into one tag: `main` publishes `edge` and `sha-<short>`; a `vMAJOR.MINOR.PATCH[-pre]` tag publishes the version and, for a final release, its minor and `latest`, then packages and pushes the chart with the same version as `appVersion`. Any other tag shape fails the job.
- The workflow's only credential is the run's own `GITHUB_TOKEN` with `packages: write`; checkouts keep no credential (`persist-credentials: false`).
- The chart refuses to render without `publicUrl` and a session secret; `charts/check.sh` lints and renders it with every values file in `charts/on-my-radar/ci/`, validates the output with kubeconform, and proves the refusals.

## 2. Owned data

| Owned                            | Kind | Notes                                                                             |
| -------------------------------- | ---- | --------------------------------------------------------------------------------- |
| `Dockerfile`                     | file | Image targets: base, deps, build, release-ui, runtime, ui-base, ui-transition, ui |
| `.github/workflows/ci.yml`       | file | The gate                                                                          |
| `.github/workflows/release.yml`  | file | Images and the chart                                                              |
| `charts/on-my-radar/Chart.yaml`  | file | The Helm chart                                                                    |
| `scripts/prepare-ui-release.mjs` | file | UI asset retention merge                                                          |
| `scripts/check-ui-serving.sh`    | file | nginx policy check                                                                |

## 3. Interface

- **Artefacts:** `ghcr.io/lucasajackson/on-my-radar` (multi-arch) and `oci://ghcr.io/lucasajackson/charts/on-my-radar`.
- **Runtime:** the app (API and web client, port 3500) and the outbox worker from the same image; see `charts/on-my-radar/README.md` for values and secrets.
- **Health:** API `/health/live` and `/health/ready`, UI `/health/live`, worker `GET /health/live`.

## 4. Failure and degradation

- A failed release job publishes nothing for that ref; the previous tags stay where they were.

## 5. Known gaps and unverified facts

- How a particular deployment sources its secrets and routes traffic is its operator's, and is not described here (ADR-0018 records one operator's choice).
