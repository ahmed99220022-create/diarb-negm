# R50 — Migration: Diarb Negm backend Railway → Render + Gmail API email

**Status: PREPARED, not deployed.** This branch (`r50-migrate`, from
main @ b37ffc6) holds everything needed. The parent executes the
browser steps below. Nothing here needs Ahmed except the Google Cloud
OAuth steps (§4) — his Google account, one 2SV tap and one consent
allow. Everything else is done without him, per his order
«اتصرف من غير ما ترجع لي».

## 1. Why this migration, in one paragraph

Railway's network cannot deliver activation email: nodemailer to
smtp.gmail.com times out on 587 and 465 (live, 2026-12-05), and the
R49 IPv4 fix did not change that — the 02:25 live re-check showed no
HTTP 500 but no email ever arrived. Railway's own docs say SMTP is
disabled on Free / Trial / Hobby plans. Railway's free trial also
ends ~28 Dec 2026. Moving hosts is therefore required twice over —
but the move alone does NOT fix email: **no no-card free host allows
outbound SMTP to Gmail on 587** (verified 2026-12-05, see §2). So
this migration does two things at once: the backend moves to Render
(the only no-card free host that runs a long-lived Node service from
GitHub), and the mail transport switches to the **Gmail API over
HTTPS (port 443)**, which no host blocks.

## 2. Host evaluation (evidence, 2026-12-05)

| Host | No card? | Free tier fits? | Outbound SMTP 587? | Verdict |
|---|---|---|---|---|
| **Render Free** | Yes — no card required (own docs + multiple 2026 guides) | Yes — 750 hrs/mo = one service 24/7, 512 MB, Frankfurt | **NO — blocked on free web services** (official docs: "Free web services can't send outbound SMTP traffic on ports 25, 465 or 587") | **CHOSEN** — with Gmail API for mail |
| Railway (current) | Yes (trial) | Trial ends ~28 Dec 2026 | **NO — disabled on Free/Trial/Hobby** (own docs + our live failure) | LEAVING |
| Koyeb Free | **NO — card required** ($29 pre-auth hold) | 512 MB, scales to zero after 1 h idle | Only port 25 blocked per FAQ (587 should work) — moot, card-gated | REJECTED (card) |
| Fly.io | **NO for sustained use** — $1 starter credit only; $5/mo credit needs a card | Pay-as-you-go; smallest always-on ~$2.19/mo | Ports not blocked at platform level, but shared egress IPs are routinely blocked by mail providers (community reports) | REJECTED (card + IP reputation) |
| Zeabur | Yes, no card | **NO — shared cluster takes no new projects since 15 Mar 2026**; the $0 Free plan now only manages a server you own elsewhere | Unknown — moot, no free compute for new accounts | REJECTED (no free compute) |
| Oracle Always Free | **NO — card required at signup** | — | — | REJECTED (card) |
| Vercel / Netlify | Yes | Serverless — would need app adaptation | Port 25 blocked; 587 varies | REJECTED (adaptation) |
| Heroku / DigitalOcean / AWS / GCP / Azure | — | No free tier / card required | — | REJECTED |

**Honest caveat on Render:** a free web service spins down after
15 minutes without inbound traffic; the next request takes ~30–60 s
to wake it. That is the price of $0. Optional mitigation (free):
an UptimeRobot free monitor pinging
`https://diarb-negm.onrender.com/health` every 5 minutes keeps it
warm. The 750-hour quota covers continuous running either way, and
the app already tolerates slow first loads (the "جارٍ الاتصال
بالمنصة…" banner exists for exactly this).

## 3. What changed in this branch

| File | Change |
|---|---|
| `render.yaml` (new, repo root) | Render Blueprint: Docker web service `diarb-negm`, plan free, region Frankfurt, branch main, `backend/Dockerfile`, `healthCheckPath: /health`. Secrets are `sync: false` (dashboard only). `SEED=false` is set explicitly — see warning below. |
| `backend/src/mail/mailer.service.ts` | **Gmail API transport (R50).** Priority: Gmail API (all three GMAIL_* vars set) → SMTP (MAIL_HOST set) → file outbox (non-prod) → fail closed (prod). No new dependency (Node 24 global fetch). Same subject/text/html/code as before. Token cached until shortly before expiry. Errors carry only the HTTP status, never a token or a code. |
| `backend/src/mail/mailer.service.spec.ts` | 6 new tests (send via API, token caching, priority over SMTP, token failure fails closed with no outbox file, send failure throws, `isGmailApi()` false when a var is missing). |
| `backend/.dockerignore` (new) | Keeps node_modules/dist/outbox/logs out of the Docker build context. |
| `backend/EMAIL.md` | R50 section: Gmail API setup steps + Render env table; Brevo marked superseded; "How the code works" updated for the new transport order. |
| `frontend/index.html` (line 1059) | `API_BASE` → `https://diarb-negm.onrender.com`. **One occurrence only** (verified by grep). Takes effect only when gh-pages is redeployed (§6). |
| `MIGRATION-R50.md` (this file) | Execution guide. |

**⚠️ SEED warning:** `main.ts` runs the demo seed unless
`SEED=false`. `render.yaml` sets `SEED=false`. If the service is
ever created manually instead of from the Blueprint, set `SEED=false`
by hand before the first deploy — a seed run would write demo data
into the LIVE Supabase DB.

**No behavior changes** besides the mail transport and the host.
The DB (Supabase) does not move. No code path outside the mailer
was touched.

## 4. Execution steps (parent — browser work)

### Step A — Merge (terminal, in ~/workspace/diarb-negm-deploy)

```bash
git branch --show-current   # MUST print `main` — never merge from a detached HEAD
git merge --no-ff r50-migrate
git push origin main
git ls-remote origin main   # must show the new merge commit
```

### Step B — Render account + service (browser, no Ahmed needed)

1. Go to https://render.com → Sign up with GitHub
   (ahmed99220022-create — the same account that owns the repo).
   No card is asked for the free tier.
2. New → Blueprint → connect repo `ahmed99220022-create/diarb-negm`,
   branch `main`. Render reads `render.yaml` and creates the web
   service **`diarb-negm`** (name it exactly this — the URL becomes
   `https://diarb-negm.onrender.com`, which is what the frontend
   already points at). If Render says the name is taken, use the URL
   it assigns and update the one `API_BASE` line in
   `frontend/index.html` before §6.
3. Wait for the first build + deploy. The first build takes several
   minutes (npm ci + nest build inside Docker).

### Step C — Env vars (browser, values stay in the browser)

In the Render dashboard → service `diarb-negm` → Environment, set
every `sync: false` var from `render.yaml` by copying its value from
the Railway dashboard (project "nurturing-heart", service
"diarb-negm" → Variables). **Never paste a value into chat, a file,
or a report.** Full list:

- `DATABASE_URL` (Supabase pooler — the DB does not move)
- `JWT_SECRET`
- `MAIL_HOST`, `MAIL_PORT`, `MAIL_SECURE`, `MAIL_USER`, `MAIL_PASS`, `MAIL_FROM` (SMTP fallback — copy anyway)
- `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`
  (from §4 below — set these after the OAuth steps, then redeploy)

Leave `OWNER_PASSWORD` and `DB_SYNCHRONIZE` **unset** (same as
Railway). `NODE_ENV=production`, `TZ=Africa/Cairo`, `SEED=false`
come from `render.yaml` — verify they are present.

### Step D — Gmail API OAuth (browser — NEEDS AHMED, ~10 min)

Ahmed must be present for his Google account: one 2SV tap on his
phone and one consent-screen allow. Exact steps (also in
`backend/EMAIL.md`):

1. https://console.cloud.google.com — sign in as
   ahmed99220022@gmail.com (2SV tap if asked).
2. Create a project (e.g. "Diarb Negm"), open it.
3. APIs & Services → Library → "Gmail API" → Enable.
4. APIs & Services → OAuth consent screen → User type External →
   app name "Diarb Negm", support + developer email
   ahmed99220022@gmail.com → Save. Under Audience → Test users,
   add ahmed99220022@gmail.com.
5. **Publish the app to Production FIRST** (OAuth consent screen →
   PUBLISH APP) — BEFORE minting the token in step 7. A refresh
   token minted while the app is in Testing expires after 7 days
   (Google's OAuth docs, "Refresh token expiration" — gmail.send is
   not in the name/email/profile exception), and it KEEPS that
   7-day expiry even if the app is published later. The app stays
   unverified — Google shows an "unverified app" warning at consent;
   Ahmed clicks through it (Advanced → Go to Diarb Negm). No
   verification submission is needed: the app is only ever used by
   his own account.
6. APIs & Services → Credentials → Create Credentials → OAuth
   client ID → Application type **Desktop app** → name "Diarb Negm
   backend" → Create. Copy Client ID + Client secret.
7. Open the auth URL (replace `<CLIENT_ID>`):
   `https://accounts.google.com/o/oauth2/v2/auth?client_id=<CLIENT_ID>&redirect_uri=http://localhost&response_type=code&scope=https://www.googleapis.com/auth/gmail.send&access_type=offline&prompt=consent`
   Sign in, allow sending email. Google redirects to
   `http://localhost/?code=<CODE>` — copy `<CODE>` from the address
   bar (the page not loading is expected).
8. Exchange the code (terminal, values pasted, never saved):
   `curl -s -X POST https://oauth2.googleapis.com/token -d "code=<CODE>&client_id=<CLIENT_ID>&client_secret=<CLIENT_SECRET>&redirect_uri=http://localhost&grant_type=authorization_code"`
   The reply's `refresh_token` is `GMAIL_REFRESH_TOKEN`.
9. Set the three GMAIL_* vars on Render (Step C) and redeploy
   (Manual Deploy → Deploy latest commit, or push any commit).

### Step E — Verify the backend (browser)

1. Open `https://diarb-negm.onrender.com/health` — must return
   `{"status":"ok",...}`. First hit after a sleep takes ~30–60 s;
   retry once before calling it a failure.
2. Check the Render Logs tab for a clean boot (no crash loop, no
   seed lines — `SEED=false` means no "seed" log lines).

### Step F — Frontend cutover (terminal)

```bash
cd ~/workspace/diarb-negm-deploy
git branch --show-current   # main
grep -c "onrender.com" frontend/index.html   # must print 1
grep -c "railway.app" frontend/index.html    # must print 0
# copy into the gh-pages worktree, verify, commit, push:
cp frontend/index.html ~/workspace/diarb-negm-deploy-gh-pages/index.html
cd ~/workspace/diarb-negm-deploy-gh-pages
ls -l index.html && sha256sum index.html
grep -c "localhost" index.html   # must print 0
git add index.html && git commit -m "R50: API_BASE -> Render (diarb-negm.onrender.com)"
git push origin gh-pages
git ls-remote origin gh-pages   # must show the new commit
# poll the live file until GitHub Pages serves the new sha (~1-3 min):
curl -s https://ahmed99220022-create.github.io/diarb-negm/ | grep -o "onrender.com" | head -1
```

### Step G — Live re-check (browser, Env 2)

1. Register a FRESH account on the live app:
   email `ahmed99220022+r50live@gmail.com`, 4-part name, password
   `TestPass2026!` (typed, never saved). **Do NOT reuse r49live**
   (already registered, state pending) or r45live.
2. Check Gmail for the activation email (subject «كود تفعيل حسابك
   في منصة ديرب نجم») — it must arrive within ~1 minute.
3. Enter the code in the app, confirm activation + sign-in work.
4. Re-verify R48 baselines intact: owed **14,250 EGP**, activities
   **42 total / 41 active**, support open **5**.
5. If the email does NOT arrive: check Render Logs for
   `activation email sent via Gmail API to ...` vs
   `Gmail API ... failed: HTTP ...` and report the exact line —
   do NOT re-run SMTP tuning (SMTP is blocked on Render by design).

### Step H — After a PASS

- Set up the optional UptimeRobot free monitor on `/health` (5-min
  interval) to avoid the 15-minute sleep.
- The Dec 12 cron `diarb-negm-free-hosting-search` is **moot** —
  the migration already happened; the parent should remove it.
- Railway: leave the service running until the cutover is verified
  (it is the instant rollback — switch `API_BASE` back and
  redeploy gh-pages). After a week of clean running on Render,
  the Railway trial (ends ~28 Dec) can simply lapse.
- Append the R50 section to
  `~/workspace/diarb-negm-test/RESULTS-LIVE-2026-11-28.md` and
  update `~/MEMORY.md` (parent owns both).

## 5. Rollback

- **Before the frontend cutover (§6):** nothing live has changed.
  Render can be deleted; Railway is still serving.
- **After the cutover, if the re-check fails:** revert the one
  `API_BASE` line to the Railway URL, redeploy gh-pages (§6
  commands), and the app is back on Railway in minutes. Then debug
  the Gmail API from the Render logs — do not touch the code.
- **If the Render service name was taken** and the URL differs:
  update the `API_BASE` line to the real URL before §6.

## 6. What needs Ahmed (complete list — nothing else)

1. **Google Cloud OAuth (§4):** sign in to console.cloud.google.com
   as ahmed99220022@gmail.com, one 2SV tap on his phone, click
   PUBLISH APP on the OAuth consent screen, allow the Gmail send
   consent (clicking through the "unverified app" warning), and (if
   the browser task cannot copy it) read the `?code=` value from the
   localhost redirect address bar.
   ~10 minutes, once.
2. Nothing else. No card, no phone-number verification, no payment,
   no domain, no decision. If the OAuth step cannot be done, the
   migration still moves the backend to Render, but activation email
   stays broken (SMTP fallback is blocked there too) — the OAuth
   step is the email fix.
