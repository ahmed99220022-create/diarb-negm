# infra/ — activation templates (no secrets, no spend)

- `terraform/` — cloud-agnostic staged sizing template.
  `terraform_data` placeholders stand in for real resources so
  it validates offline; replace them with the chosen cloud's
  LB / container service / managed Postgres+PgBouncer / Redis /
  CDN / object storage at activation. `terraform.tfvars.example`
  has placeholders only; secret values live in the cloud secret
  manager, never in tfvars.
- `compose/docker-compose.staging.yml` — staging-shaped stack
  (Postgres, Redis, PgBouncer transaction pooling, 2 API
  replicas with all `SCALE_*` flags on) for load tests and
  activation rehearsal on one host. Copy `.env.example` to
  `.env` and fill locally; `.env` is gitignored.

Sequence: `docs/global-scale-activation-checklist.md`.
Design notes: `docs/global-scale-ready.md`.
