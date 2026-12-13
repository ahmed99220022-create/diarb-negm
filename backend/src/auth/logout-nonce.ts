// Team B (offline logout) — revocation nonce for completing a logout
// whose server call never landed (offline).
//
// Problem: POST /auth/logout needs the bearer token, but the client
// destroys the token locally at logout (shared-device hygiene). If
// that call fails offline, nothing can later prove "revoke my
// session" without resurrecting the credential — so a copied token
// stayed valid until expiry.
//
// Fix: every non-impersonation JWT carries a random `lo` claim; the
// server stores only sha256(lo) on the user row (logoutNonceHash).
// At logout the client persists {sub, lo} — a value that authorises
// ONLY revocation, never API access — and retries
// POST /auth/logout-pending {userId, nonce} on reconnect/boot. The
// server verifies the hash (timing-safe), bumps tokenVersion and
// clears the hash, so replay is a no-op. A newer sign-in overwrites
// the hash, which supersedes any stale pending logout. Impersonation
// tokens never carry `lo` (ending impersonation must not revoke the
// employee's real session; the guard already blocks imp logout).
import * as crypto from 'crypto';

export function makeLogoutNonce(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashLogoutNonce(nonce: string): string {
  return crypto.createHash('sha256').update(String(nonce), 'utf8').digest('hex');
}

export function verifyLogoutNonce(
  nonce: unknown,
  storedHash: string | null | undefined,
): boolean {
  if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 256) {
    return false;
  }
  if (!storedHash || !/^[0-9a-f]{64}$/i.test(storedHash)) return false;
  const got = Buffer.from(hashLogoutNonce(nonce), 'hex');
  const want = Buffer.from(storedHash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
