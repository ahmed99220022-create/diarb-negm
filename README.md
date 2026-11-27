# Diarb Negm — deploy (free tier)

Backend: NestJS (Docker) on Render. Frontend: static site on Render serving `frontend/index.html`.

## Required env vars on the backend service (set in the Render dashboard, never in this repo)
- `DATABASE_URL` — Supabase Postgres connection string (transaction pooler URI)
- `JWT_SECRET` — long random string
- `OWNER_PASSWORD` — owner login password (applied to the owner account on boot; bcrypt-hashed only)
- `PORT` — set automatically by Render
- `SEED` — leave unset (seeds the demo catalog on first boot when the users table is empty)

## Frontend
`frontend/index.html` is the Space export (v28). Change the single `API_BASE` const to the
deployed backend URL before publishing the static site.
