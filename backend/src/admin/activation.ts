// R48 — account activation: the ONE derivation + the ONE owner-vouch
// flag set. Pure functions — no Nest, no DB — so the unit spec can
// cover them without booting anything.
//
// Background (found live 2026-12-04): a NEW email-only customer
// registered but could never be activated — no activation email can be
// delivered while outbound mail is suspended (Mailjet ticket 4366017),
// the owner panel had NO activate control, and an owner password reset
// did NOT flip the activation flag for email accounts (it did for
// phone-only accounts, R41). Consequence: no new email customer could
// use the platform at all.
//
// The activation flag is INDEPENDENT of the account status: a pending
// account reads status 'active' (the default) while still refused at
// the login gate. Activation = at least one verified flag:
//   - email accounts: emailVerified (the flag login-email checks)
//   - phone-only accounts: phoneVerified (the flag phone login checks)
//   - an account with both contacts: both flags.

/** The activation state every directory read returns: 'pending' iff
 *  NEITHER activation path completed (not emailVerified and not
 *  phoneVerified), else 'active'. */
export function userActivationStatus(u: {
  emailVerified?: boolean | null; phoneVerified?: boolean | null;
}): 'pending' | 'active' {
  return !u.emailVerified && !u.phoneVerified ? 'pending' : 'active';
}

/** The flags an owner vouch sets: the verified flag matching each
 *  contact the account actually has. Flips the activation flag ONLY —
 *  it must not set a password, change the status, or bypass anything
 *  else. An account with neither contact gets no flag (nothing to
 *  verify against), so the caller can report activated: false. */
export function ownerActivationFlags(u: {
  email?: string | null; phone?: string | null;
}): { emailVerified: boolean; phoneVerified: boolean } {
  return { emailVerified: Boolean(u.email), phoneVerified: Boolean(u.phone) };
}
