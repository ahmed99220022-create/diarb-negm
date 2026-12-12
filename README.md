# Diarb Negm — ديرب نجم

Super-app for Diarb Negm: customer/vendor/employee/courier/owner panels,
orders, bookings, delivery, subscriptions/commissions, notifications.

## Live (all free, no card — see docs/ops-runbook.md)
- Frontend: GitHub Pages https://ahmed99220022-create.github.io/diarb-negm/
  (mirror: Cloudflare Pages https://diarb-negm.pages.dev)
- Backend: NestJS (Docker) on Railway
  https://diarb-negm-production.up.railway.app — `GET /health` (liveness +
  build commit + counters), `GET /health/ready` (DB readiness)
- Database/storage: Supabase Postgres (Aiven free standby ready, not switched)
- Fallback backend plan: Render blueprint (`render.yaml`, `MIGRATION-R50.md`)

## Docs
- Operations, monitoring, rollback, quota watch: `docs/ops-runbook.md`
- Data-loss restore procedure: `docs/restore-procedure.md`
- Free AI/smart opportunities (proposals only): `docs/ai-opportunities.md`
- Backend API contract: `backend/API.md`

## Required env vars on the backend service (dashboard only, never in git)
`DATABASE_URL`, `JWT_SECRET`, `OWNER_PASSWORD`, `SEED=false` in production,
Gmail API vars (see `backend/EMAIL.md`), Supabase storage vars, VAPID vars.
`PORT` is set by the platform. Full name list: `docs/restore-procedure.md` §2.3.

## Frontend
`frontend/index.html` is the single-file app; `API_BASE` is the one line
changed per deploy target. Publish via `tools/stamp-version.sh` (stamps
build, copies sw.js/manifest/icons/_headers, minifies, verifies).
