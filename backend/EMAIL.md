# Real email for activation codes (R35)

Ahmed, 2026-12-02: the activation code must arrive by **real email** —
never on screen, never in an API response. This file is the setup guide
for the parent / whoever owns the Railway project.

## Provider choice: Brevo (free tier)

| Provider | Free tier | Card? | Phone? | No-domain sending to arbitrary users? | Verdict |
|---|---|---|---|---|---|
| **Brevo** | **300 emails/day, permanent** | No | No | **Yes** — single verified sender address (a Gmail) | **CHOSEN** |
| SendGrid | 100/day, **60-day trial only** (free plan retired May 2025) | No | **Yes — phone verification + 2FA mandatory at signup** | Yes, single sender | Rejected: trial expires + phone required (phone is forbidden) |
| Resend | 100/day | No | No | **No** — without a verified domain it only sends to the account owner's own address | Rejected: cannot deliver to arbitrary users |
| Mailjet | 200/day (6,000/month) | No | No | Yes, single verified sender | Fallback if Brevo fails |
| Gmail SMTP | 500/day | No | No, but needs **2SV + app password** | Yes | Rejected for now: 2SV was deferred by Ahmed; revisit only if he enables 2SV |

Why Brevo: the only provider found with a *permanent* free tier, no card,
no phone, and single-sender verification — Brevo emails a confirmation
link to the sender address (Ahmed's Gmail) and clicking it verifies it.
No custom domain is required (domain DKIM/SPF is optional and only
improves deliverability). The backend speaks plain SMTP via nodemailer,
so switching providers later is env-vars only, no code change.

Caveats (be honest about them):
- New Brevo accounts must pass Brevo's **account approval** before
  sending opens; plan for a wait (hours, sometimes a day) after signup.
- Free senders share Brevo's IPs; activation mail may land in Spam for
  some recipients — the app tells users to check Spam and offers resend.
- 300/day is far above the app's registration volume.

## Railway env vars (set these in the Railway service — never in git)

| Var | Value |
|---|---|
| `MAIL_HOST` | `smtp-relay.brevo.com` |
| `MAIL_PORT` | `587` |
| `MAIL_SECURE` | `false` (STARTTLS on 587) |
| `MAIL_USER` | Brevo login email (e.g. `ahmed99220022@gmail.com`) |
| `MAIL_PASS` | Brevo **SMTP key** (NOT the API key, NOT the account password) — generated under SMTP & API → SMTP keys |
| `MAIL_FROM` | `Diarb Negm <ahmed99220022@gmail.com>` — must be the **verified sender** address |

No other mail env vars exist. `MAIL_OUTBOX_DIR` is optional (test
default: `<backend>/mail-outbox`); it is only used when `MAIL_HOST` is
unset in a non-production environment.

## Brevo setup steps (browser — see "status" below)

1. Sign up at https://app.brevo.com/account/register with Ahmed's
   email `ahmed99220022@gmail.com` (no card, no phone asked).
2. Confirm the account email (Brevo sends a verification link).
3. **Verify the sender:** Senders, Domains & Dedicated IPs → Senders →
   Add a sender → `ahmed99220022@gmail.com` → click the confirmation
   link Brevo emails to that address.
4. **Create the SMTP key:** Account → SMTP & API → SMTP keys → create
   one, name it `diarb-negm-railway`, copy the value **once**.
5. Set the six Railway env vars above (values from steps 3–4), redeploy.
6. Smoke-test: register a test account in the live app with a
   plus-address (`ahmed99220022+r35live@gmail.com`); the code must arrive
   in Ahmed's Gmail inbox within ~1 minute; activating with it must work.

## How the code works now

- `POST /auth/register-email` and `POST /auth/resend-code` return
  `{email, purpose, sent: true}` — **no `code`, no `devOnly` field**.
  The code exists only as a bcrypt hash in `otp_codes` plus the email
  itself.
- `MailerService` (`backend/src/mail/mailer.service.ts`) sends via
  SMTP when `MAIL_HOST` is set. When it is **not** set:
  - `NODE_ENV === 'production'` → sending **throws** (fail closed;
    the code is never returned as a fallback).
  - otherwise → the email is appended to `<outbox>/outbox.jsonl`
    (file transport, test only).
- `GET /auth/_test/last-code?email=...` returns the latest file-outbox
  code for an address. **404 when `NODE_ENV === 'production'`** and
  404 when SMTP is configured — it can never leak a live code.
- The frontend no longer stores or displays any code: step 2 tells the
  user to check their email (incl. Spam) and offers resend. The old
  client-side code generator/comparator and the `.reg-code-box` display
  were deleted (R35).
- `register-email` for an **unverified** existing address re-issues a
  fresh code instead of 400ing, so a retry after a failed first send
  works. A **verified** address still 400s (`Email already registered`).

## Resend cooldown (R35 follow-up, D9 / D-67)

- `POST /auth/resend-code` and the `register-email` re-issue branch are
  rate-limited: **at most one code per email per 60 seconds**. A faster
  retry gets **HTTP 429** (`Please wait a minute before requesting a
  new code`) and no new code is issued. The check lives in
  `issueEmailCode`, so every re-issue path is covered; a first-ever
  registration is never throttled (no prior code exists).
- The frontend maps 429 to an Arabic «wait a minute» toast (resend,
  register-form resubmission). No code is ever returned in any response,
  including 429s.
- D-67's remaining half — a wrong-code attempt cap / lockout on
  `verify-email` — is NOT implemented here; it needs a coordinator
  decision on the lockout shape and is flagged in the R35 report.

## Expired vs wrong code (R35 follow-up, D6)

- The backend already distinguished them (`Activation code invalid or
  expired` vs `Wrong activation code`); the frontend used to show one
  toast for both. Now an expired/used code shows «انتهت صلاحية هذا
  الكود — اضغط «إعادة إرسال الكود» ليصلك كود جديد على إيميلك» and the
  step-2 modal's resend button is the offer; a wrong code keeps the
  «غير صحيح — راجع الإيميل» toast.

- **Phone OTP** (`POST /auth/otp/request`): still returns the code with
  `devOnly: true` — that is an **SMS** flow with no provider connected.
  Out of scope for this round; needs a separate SMS-provider round.
- **Owner password resets** (`POST /admin/users/:id/reset-password`,
  employee temp passwords): the temp password is returned **once to
  the owner** on screen, and the owner hands it to the user out of
  band. There is no email flow to replace — many accounts are
  phone-only with no email on file. Optional follow-up: also email the
  temp password when the user has an email address.
- No forgot-password-by-email flow exists in the app at all.
