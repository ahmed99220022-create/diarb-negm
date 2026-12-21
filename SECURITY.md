# Security policy

## Reporting a vulnerability

Please report privately via GitHub's **private vulnerability
reporting** (repository → Security → "Report a vulnerability") rather
than opening a public issue. If that is unavailable, contact the
repository owner directly. Please do not include real user data,
passwords, or tokens in a report.

## Supply-chain controls in this repository

- GitHub Actions are pinned to full commit SHAs; checkouts do not
  persist credentials (`.github/workflows/ci.yml`).
- Docker images are pinned by digest; Dependabot covers npm,
  GitHub Actions, Docker and docker-compose (`.github/dependabot.yml`).
- The CI `supplychain` job runs on every pull request to `main` and
  every push to `main`: pin/secret tripwire
  (`.github/ci/supplychain-check.sh`), `npm audit` production gate
  (high+), a CycloneDX SBOM artifact generated from the lockfile, and
  a Trivy scan of the built backend image (fixable HIGH/CRITICAL
  fails). CodeQL (`.github/workflows/codeql.yml`) runs on the same
  triggers plus weekly.
- npm install scripts are off in CI and Docker builds; only the
  allowlisted native packages (`bcrypt`, `@parcel/watcher`) are
  rebuilt explicitly.
- No real secrets in git: platform secrets live in the hosting
  providers' secret stores (`render.yaml` uses `sync: false`).

## Owner-only repository settings (not in git — verify in GitHub UI)

These cannot be set from the repository contents and must be enabled
by the owner in GitHub settings:

1. Branch protection on `main`: require pull requests, require the
   CI light-gate checks (Lint, Unit, Frontend, Supply chain) and
   CODEOWNERS review before merge; block force pushes.
2. Secret scanning + push protection (Settings → Code security).
3. Dependabot alerts + security updates (Settings → Code security).
4. Actions permissions: default `GITHUB_TOKEN` read-only; allow only
   actions from verified creators / this repository if feasible.
5. Private vulnerability reporting (Settings → Code security).
