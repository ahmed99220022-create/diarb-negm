# Team L — auth deep audit (2026-12-13, local/staging only)

Base `40d30f2`, branch `audit-auth-fix`. Exploit tests:
`backend/src/auth/auth-deep-audit.spec.ts` (red on base: 12 failed /
4 passed; green after: 16/16).

## HIGH fixed

1. **Pre-hijack via unverified re-register.** First registrant of an
   email/phone could plant his password/name/phone; the real owner
   re-registering + entering the code activated the attacker's
   credential. Now re-registration writes nothing to the account:
   password/name/phone/gender ride the code row as *pending*
   (`otp_codes.pending*`, migration
   `audit-auth-pending-credential.sql`) and bind only when the code
   is verified **together with that same password**
   (`verify-email`/`verify-phone` `password`, required when pending
   exists; frontend activation step asks for it). Applying a pending
   password bumps `tokenVersion`.
2. **Phone squatting.** An unproven claim (neither email- nor
   phone-verified, plain customer, no employee vouch) no longer
   blocks anyone: it is detached on a competing registration /
   `PATCH /auth/me`. Proven holders are never detached.
   Residual: without an SMS/WhatsApp ownership proof, an attacker
   who verifies his *own* email while claiming a victim phone
   becomes a proven holder — only phone-ownership verification
   closes that (decision point).
3. **Staff permission provenance.** A role-less active employee read
   ALL orders/bookings/refunds (customer base carries `orders.view`
   for own rows). Platform-wide/scoped staff access now requires the
   code in the explicit custom role itself
   (`customRolePermissions`, `staffMayReadAll`,
   `staffMayAccessVendor`); `scopeVendorId` without a valid custom
   role grants nothing; a `customRoleId` pointing at a base role row
   (seeded `admin` = `*`) grants nothing; dashboard counters and
   subscription reads use the same provenance.
4. **JWT no-exp.** Secure default 30-day `exp`,
   `JWT_EXPIRES_IN_SECONDS` configurable; `0` = explicit opt-in back
   to Ahmed's R59 no-expiry decision. `tokenVersion` revocation
   unchanged. Existing no-exp tokens remain valid until
   logout/password change (decision point: forcing expiry at deploy
   logs everyone out).

## Medium fixed

- `scopeVendorId` scoping (above; `assignRole` refuses base roles
  and scope-without-role).
- OTP budget: 5 codes/identifier+purpose/hour counted in DB under
  the per-identifier issue lock (email + phone); 5-guess budget was
  already atomic and now also counts password-binding mismatches.
- Enumeration: unverified re-register response is indistinguishable
  from fresh registration (`reissued` flag removed); resend stays
  generic. Residual (accepted, Ahmed returning-customer UX): a
  *verified* email/phone is distinguishable at registration.
- Lockout DoS: tight 5/15 min budget is identifier+IP; global
  identifier cap 20/15 min stops distributed guessing.
- Dead login-OTP endpoints `POST /auth/otp/request|verify` removed
  (488 routes; inventory/API.md updated).
- Owner env rotation: unchanged `OWNER_PASSWORD` is a no-op;
  changed value rotates **and revokes sessions**; short env refused
  in production. While the env var stays set it remains boot-time
  source of truth — remove/rotate it after use (decision point).
- Offline logout: both logout paths clear token + per-account local
  drafts (join/advertise/onboarding incl. payment fields), signed
  cart, saved screen — no network needed.
- Base-role least privilege: admin-only codes (`*`, `admin.*`,
  `refunds.execute`, …) are stripped from base-role extras at read
  time and refused at write time on customer/vendor/courier rows.

## Before publish (not done here)

Backup → `migrations/run-all.sh` (adds pending columns) →
schema-drift 0 → gradual deploy. No push/deploy/prod touched.
