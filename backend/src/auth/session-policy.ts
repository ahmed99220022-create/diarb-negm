// Continuous-session policy (2026-12-13, local integration branch).
//
// Ahmed's product rule: sign in once and stay signed in — no periodic
// password prompt. The security shape that makes that safe:
//   * access JWT: 10 minutes, in memory only on web, auto-renewed;
//   * refresh token: opaque, rotating, single-use, HASH-only at rest,
//     in an HttpOnly cookie on web / platform secure storage on mobile;
//   * reuse of an already-rotated refresh token (outside a short
//     concurrent-tab leeway) revokes the whole session family;
//   * every device is a registry row the user/admin can revoke, and
//     revocation is checked by the guard on every request, so a
//     revoked device dies immediately, not at access-token expiry;
//   * risk (fingerprint change on refresh) does not log the user out —
//     it flags the session for step-up (password re-entry) before
//     sensitive actions only.
import * as crypto from 'crypto';

export const ACCESS_TOKEN_TTL_SECONDS = 10 * 60;
/** Sliding idle lifetime of a refresh session: every successful
 *  rotation extends it, so an active user is never asked for a
 *  password again. Only a device idle this long must sign in again.
 *  Admin (owner) sessions get the shorter window. */
export const REFRESH_IDLE_DAYS = 180;
export const REFRESH_IDLE_DAYS_ADMIN = 30;
/** Concurrent-tab leeway: two tabs refreshing with the same token
 *  within this window is a race, not theft. After it, presenting an
 *  already-rotated token is reuse and revokes the family. */
export const REFRESH_REUSE_LEEWAY_MS = 15_000;
/** Step-up freshness for sensitive actions. */
export const STEP_UP_FRESH_MS = 15 * 60 * 1000;
export const REFRESH_COOKIE_NAME = 'dn_refresh';

export function refreshIdleMs(role: string | null | undefined): number {
  const days = role === 'admin' ? REFRESH_IDLE_DAYS_ADMIN : REFRESH_IDLE_DAYS;
  return days * 24 * 60 * 60 * 1000;
}

/** Absolute session cap (Phase2 track B): sliding idle expiry alone
 *  means a stolen refresh token used regularly lives forever.
 *  Customers stay CONTINUOUS by default (Ahmed's rule: no periodic
 *  password) — cap 0 = no absolute cap. The owner (admin) gets a
 *  90-day absolute cap by default on top of the 30-day idle window:
 *  one password re-entry per quarter for the highest-value account.
 *  Env overrides (days, 0 disables): AUTH_ABSOLUTE_SESSION_DAYS_ADMIN,
 *  AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER. Recommended if ChatGPT/Ahmed
 *  want tighter: admin 30–90, vendor/employee-bearing accounts 180
 *  (needs a binding-aware cap — role alone cannot see vendor/employee
 *  links), customers 0 or 365 with step-up-only renewal. */
export const ABSOLUTE_SESSION_DAYS_ADMIN_DEFAULT = 90;
export function absoluteSessionCapMs(
  role: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const key = role === 'admin'
    ? 'AUTH_ABSOLUTE_SESSION_DAYS_ADMIN' : 'AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER';
  const raw = env[key]?.trim();
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n * 24 * 60 * 60 * 1000;
  }
  return role === 'admin'
    ? ABSOLUTE_SESSION_DAYS_ADMIN_DEFAULT * 24 * 60 * 60 * 1000 : 0;
}
/** Effective session expiry: idle window, clamped by absolute cap
 *  measured from session creation. Returns null when already past cap. */
export function sessionExpiry(
  role: string | null | undefined, createdAtMs: number, nowMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Date | null {
  const cap = absoluteSessionCapMs(role, env);
  const idle = nowMs + refreshIdleMs(role);
  if (!cap) return new Date(idle);
  const hard = createdAtMs + cap;
  if (nowMs >= hard) return null;
  return new Date(Math.min(idle, hard));
}

/** Grace redemptions per rotated token inside the leeway window.
 *  Unbounded grace let one stolen token fork into unlimited parallel
 *  live branches within 15 s, none of which reuse detection could
 *  ever catch. Capped: 1 rotation + up to 3 grace branches (multi-tab
 *  storms; the web client also serializes refresh across tabs with
 *  Web Locks). Past the cap that presentation fails 401 WITHOUT
 *  central revoke — a shared-cookie tab simply retries with the
 *  newest cookie. */
export const REFRESH_GRACE_MAX_REDEMPTIONS = 3;

/** Step-up tiers (Phase2 track B). Tier 0: ordinary use, access
 *  token only. Tier 1: password proof within STEP_UP_FRESH_MS
 *  (POST /auth/step-up; frontend prompts + retries once on
 *  STEP_UP_REQUIRED). Tier 2: password in the request itself. */
export const STEP_UP_TIER1_ACTIONS = [
  'auth.impersonate', 'auth.sessions.revoke-all', 'auth.logout-all',
  'admin.user.reset-password', 'admin.user.sessions.revoke',
  'admin.user.disable', 'admin.user.delete', 'admin.role.assign',
  // auth/stepup-coverage: alternate-route audit closed the former
  // follow-ups — every route that reaches the same sensitive write
  // is gated at the service layer (sid-less/impersonation fails
  // closed), not only the canonical controller path.
  'admin.role.create', 'admin.role.update', 'admin.role.delete',
  'admin.user.grant', 'admin.user.revoke', 'admin.user.reactivate',
  'admin.user.identity-change', 'admin.user.activate',
  'admin.employee.create', 'admin.employee.status-change',
  'admin.employee.delete', 'admin.employee.reset-password',
  'backup.create', 'backup.download', 'backup.delete',
  'owner.payment-details.change', 'admin.config.write',
  'vendor.bank-details.change', 'vendor.approve', 'vendor.status',
  'vendor.active-toggle', 'vendor.create-by-owner', 'vendor.delete',
  'fees.vendor-terms', 'fees.change-fees', 'fees.grant-trial',
  'fees.category-tiers', 'fees.delivery-fees', 'fees.fee-matrix',
  'subscription.plan.create', 'subscription.plan.update',
  'subscription.plan.delete', 'subscription.create',
  'subscription.delete', 'subscription.suspend',
  'subscription.cancel', 'subscription.reactivate',
  'subscription.freeze', 'subscription.extend-grace',
  'subscription.receipt.confirm', 'subscription.receipt.reject',
  'subscription.cash-paid', 'subscription.record-payment',
  'subscription.commission-cash-paid',
  'subscription.commission-delegate',
  'hosting.payment.initiate', 'hosting.switch.request',
  'admin.seed-demo', 'courier.approve', 'courier.suspend',
  'courier.delete', 'vendor.team.grant',
] as const;
export const STEP_UP_TIER2_ACTIONS = [
  'auth.change-password', 'admin.reset',
] as const;
// Still tier-0 by design: backup list/status (panel render; the
// file itself is tier-1), vendor self-registration incl. initial
// payment details (approval is tier-1), employee name/title edits
// (status change is tier-1), member name/city edits (email/phone
// change is tier-1).

/** Opaque refresh token: dnr.<sessionId>.<256-bit secret>. The session
 *  id is a lookup hint only; the secret is the credential. Only the
 *  SHA-256 hash of the whole token is ever stored. */
export function mintRefreshToken(sessionId: string): string {
  return `dnr.${sessionId}.${crypto.randomBytes(32).toString('base64url')}`;
}
export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}
export function parseRefreshToken(token: unknown): { sessionId: string } | null {
  if (typeof token !== 'string') return null;
  const m = /^dnr\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{32,})$/.exec(token.trim());
  return m ? { sessionId: m[1] } : null;
}

export interface RequestContext {
  ip?: string | null;
  userAgent?: string | null;
  /** 'web' (cookie) | 'mobile' (body token -> Keychain/Keystore). */
  client?: string | null;
  deviceLabel?: string | null;
  origin?: string | null;
}
export function isMobileClient(ctx?: RequestContext | null): boolean {
  return /^(mobile|android|ios)$/i.test(String(ctx?.client ?? ''));
}

/** Coarse device fingerprint for risk signalling only — never an
 *  identity proof. UA family + platform, hashed; raw UA/IP are not
 *  stored (privacy + the registry UI shows a friendly label only). */
export function deviceFingerprint(ctx?: RequestContext | null): string {
  const ua = String(ctx?.userAgent ?? '').toLowerCase();
  const family = /android/.test(ua) ? 'android'
    : /iphone|ipad|ios/.test(ua) ? 'ios'
    : /windows/.test(ua) ? 'windows'
    : /macintosh|mac os/.test(ua) ? 'macos'
    : /linux/.test(ua) ? 'linux' : 'other';
  const browser = /edg\//.test(ua) ? 'edge'
    : /chrome|crios/.test(ua) ? 'chrome'
    : /firefox|fxios/.test(ua) ? 'firefox'
    : /safari/.test(ua) ? 'safari' : 'other';
  return crypto.createHash('sha256')
    .update(`${family}|${browser}|${isMobileClient(ctx) ? 'mobile' : 'web'}`)
    .digest('hex').slice(0, 32);
}
export function ipHash(ip?: string | null): string | null {
  if (!ip) return null;
  // /24 (v4) bucket: carrier NAT churn inside a block is not risk.
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip.trim());
  const bucket = v4 ? `${v4[1]}.0/24` : ip.trim().split(':').slice(0, 4).join(':');
  return crypto.createHash('sha256').update(bucket).digest('hex').slice(0, 32);
}
export function deviceLabel(ctx?: RequestContext | null): string {
  const given = String(ctx?.deviceLabel ?? '').trim().slice(0, 80);
  if (given) return given;
  const ua = String(ctx?.userAgent ?? '');
  if (/android/i.test(ua)) return 'موبايل أندرويد';
  if (/iphone/i.test(ua)) return 'آيفون';
  if (/ipad/i.test(ua)) return 'آيباد';
  if (/windows/i.test(ua)) return 'كمبيوتر ويندوز';
  if (/macintosh/i.test(ua)) return 'ماك';
  return isMobileClient(ctx) ? 'تطبيق الموبايل' : 'متصفح ويب';
}

/** Refresh-cookie attributes. Web frontend and API are different
 *  origins in production (GitHub/Cloudflare Pages -> Railway), so the
 *  cookie must be SameSite=None + Secure + Partitioned (CHIPS) to be
 *  sent on credentialed fetch at all; CSRF is then handled by the
 *  custom-header + Origin-allowlist check on cookie-authenticated
 *  endpoints (see AuthController.assertCookieRequest). Same-site
 *  deployments can set AUTH_COOKIE_SAMESITE=lax. Local http dev gets
 *  a non-Secure Lax cookie so localhost works. */
export function refreshCookieOptions(
  env: NodeJS.ProcessEnv = process.env,
  maxAgeMs: number = REFRESH_IDLE_DAYS * 24 * 60 * 60 * 1000,
): { httpOnly: true; secure: boolean; sameSite: 'none' | 'lax' | 'strict'; partitioned: boolean; path: string; maxAge: number } {
  const raw = String(env.AUTH_COOKIE_SAMESITE ?? '').trim().toLowerCase();
  const local = env.NODE_ENV === 'development' || env.NODE_ENV === 'test' || env.LOCAL_DEV === 'true';
  const sameSite = raw === 'lax' || raw === 'strict' || raw === 'none'
    ? raw : (local ? 'lax' : 'none');
  const secure = sameSite === 'none' ? true : !local;
  return {
    httpOnly: true,
    secure,
    sameSite,
    partitioned: sameSite === 'none',
    // Only ever sent to /auth/* (refresh, logout) — never attached to
    // ordinary API calls, which use the Bearer access token.
    path: '/auth',
    maxAge: maxAgeMs,
  };
}
export function serializeRefreshCookie(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
  maxAgeMs?: number,
): string {
  const o = refreshCookieOptions(env, maxAgeMs);
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(value)}`,
    `Path=${o.path}`,
    `Max-Age=${Math.floor(o.maxAge / 1000)}`,
    'HttpOnly',
    `SameSite=${o.sameSite[0].toUpperCase()}${o.sameSite.slice(1)}`,
  ];
  if (o.secure) parts.push('Secure');
  if (o.partitioned) parts.push('Partitioned');
  return parts.join('; ');
}
export function clearRefreshCookie(env: NodeJS.ProcessEnv = process.env): string {
  return serializeRefreshCookie('', env, 0);
}
export function readRefreshCookie(cookieHeader: string | undefined | null): string | null {
  if (!cookieHeader) return null;
  for (const part of String(cookieHeader).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === REFRESH_COOKIE_NAME) {
      try { return decodeURIComponent(part.slice(i + 1).trim()) || null; }
      catch { return null; }
    }
  }
  return null;
}

/** Step-up gate: sensitive actions need a password proof within
 *  STEP_UP_FRESH_MS, or a session not flagged risky. `authTime` is
 *  the last password/step-up instant carried in the access claims
 *  and mirrored on the session row. */
export function stepUpSatisfied(
  s: { authTime?: number | null; stepUpRequired?: boolean | null },
  now = Date.now(),
): boolean {
  if (s.stepUpRequired) return false;
  if (typeof s.authTime !== 'number') return false;
  const age = now - s.authTime;
  // Future authTime (clock skew beyond 60 s, or a forged/corrupt row)
  // must not satisfy step-up forever: age would stay negative.
  return age >= -60_000 && age <= STEP_UP_FRESH_MS;
}
