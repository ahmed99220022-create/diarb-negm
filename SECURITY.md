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
- The runtime image ships no npm/corepack: after `npm ci` the
  Dockerfile strips them (CMD/HEALTHCHECK run `node` directly), so
  CVEs in npm's bundled dependencies (e.g. the 22 HIGH in bundled
  `tar` 7.5.22 found by Trivy on 2026-12-22) cannot ride into
  production, and it apk-upgrades `busybox`/`busybox-binsh`/
  `ssl_client` to a `>=1.38.0-r12` floor (CVE-2026-124747). No
  `.trivyignore` entries: a HIGH finding is fixed in the image or
  it fails the gate; any future ignore needs a documented owner
  exception decision first.
- No real secrets in git: platform secrets live in the hosting
  providers' secret stores (`render.yaml` uses `sync: false`).

## Owner-only repository settings (not in git — verify in GitHub UI)

These cannot be set from the repository contents and must be enabled
by the owner in GitHub settings:

1. Branch protection on `main`: require pull requests and block
   force pushes. Require the FULL gate checks by their exact job
   names — not only the light jobs (adv8 P1-2: the old wording let
   a PR merge without e2e/Python/CodeQL): `Lint (eslint)`,
   `Unit (jest, backend/src)`,
   `Frontend script blocks (syntax; eslint in lint job)`,
   `Supply chain (audit + secret scan + SBOM + pins + image scan)`,
   every `Jest e2e shard N/16` (or the
   `Gate summary (all jobs + e2e coverage)` job that requires
   them all), `Python FULL (test-e2e.py)`, and
   `CodeQL (javascript-typescript)`. CODEOWNERS review: with a
   solo owner, requiring code-owner approval blocks the owner's
   own PRs (he cannot approve himself), so either do NOT require
   it (CODEOWNERS then only requests review on Dependabot/other
   authors' PRs) or add a second trusted reviewer first — owner
   decision, recorded here once made. Until this is set in the
   GitHub UI it is NOT RUN / unverified from the tree.
2. Secret scanning + push protection (Settings → Code security).
3. Dependabot alerts + security updates (Settings → Code security).
4. Actions permissions: default `GITHUB_TOKEN` read-only; allow only
   actions from verified creators / this repository if feasible.
5. Private vulnerability reporting (Settings → Code security).

## Report-only checks ledger (adv8 P1-4)

These checks report but do not fail CI. Each has an owner and a
REVIEW-BY date; at that date it is either flipped to a hard gate
or renewed here with a reason — never silently permanent.

| Check | Why report-only | Owner | REVIEW-BY |
|---|---|---|---|
| npm audit prod moderate+ | current moderate set untriaged | platform owner | 2027-01-22 |
| npm audit all deps (dev incl.) high+ | known dev-only advisories | platform owner | 2027-01-22 |
| Trivy MEDIUM + unfixed (image) | noise vs actionable fixable HIGH/CRITICAL hard gate | platform owner | 2027-01-22 |
| Trivy filesystem scan | first-pass visibility | platform owner | 2027-01-22 |
| CircleCI dev-inclusive audit | mirrors GitHub dev audit | platform owner | 2027-01-22 |
| CodeQL alerts | alerts triaged in Security tab; job green != no alerts | platform owner | 2027-01-22 |

## Known limits (adv8 P1-6 / P2 — owner decisions, not in git)

- The image Trivy scans is built in CI; production images are
  built by Railway/Render from source. Same digest-pinned base,
  but the published image itself is not the scanned artifact.
  Closing this needs scanning the published digest or deploying
  the CI-built image — a hosting/owner decision.
- SBOMs (full + production-only) are unsigned CI artifacts
  (GitHub: 90-day retention); there is no SLSA/cosign/attestation
  and the frontend publish provenance is unsigned. Adding
  attestations needs workflow permission changes
  (id-token/attestations write) — owner decision. Exceptions
  group Ha #27 (2026-12-22) binds the Trivy-scanned image digest
  + commit into a `scanned-image-digest` artifact beside the
  SBOM; the published Railway image is still NOT proven equal
  to that digest (attestation/published-digest scan NOT RUN).
- CircleCI runs only on `main` + `ci-verify-*` pushes (metered
  credits): PRs including Dependabot get GitHub CI only before
  merge, and CircleCI Python FULL is a separate workflow, so a
  green CircleCI summary alone is never a full-gate claim.
- apt pins: `supplychain-check.sh` enforces a version pin (or a
  major-versioned package name such as `postgresql-16`) for every
  apt install in workflows, CircleCI, Dockerfiles and tracked
  shell scripts. The one documented exception is CircleCI
  ensure-tools' `python3`/`curl`/`tzdata` on the digest-pinned
  executor image — exact apt pins rot as the archive rotates.
  Exceptions group Ha #32 (2026-12-22): those three now carry
  recorded major-version pins in `.github/ci/apt-tool-pins.txt`,
  verified installed-side in ensure-tools and candidate-side by
  the weekly `apt-pin-rot` workflow, both failing loudly on
  drift; any new unpinned package anywhere fails the check.
- GitHub Pages does not serve `frontend/_headers`; the CSP there
  only applies on the Cloudflare mirror. Google Fonts CSS is
  dynamic (no SRI possible) unless self-hosted.
