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
/** Stored `expiresAt` when neither an idle window nor an absolute
 *  cap is configured: the column is NOT NULL, so "no expiry" is a
 *  far-future sentinel, never a real deadline. Enforcement is by
 *  policy (sessionPolicyExpired), not by this column alone — a
 *  legacy row whose stored expiry passed under the retired
 *  30d/180d idle windows is still live while idle+cap are unset. */
export const SESSION_NO_EXPIRY_AT = new Date(
  Date.UTC(9999, 11, 31, 23, 59, 59),
);
/** Concurrent-tab leeway: two tabs refreshing with the same token
 *  within this window is a race, not theft. After it, presenting an
 *  already-rotated token is reuse and revokes the family. */
export const REFRESH_REUSE_LEEWAY_MS = 15_000;
/** Step-up freshness for sensitive actions. */
export const STEP_UP_FRESH_MS = 15 * 60 * 1000;
export const REFRESH_COOKIE_NAME = 'dn_refresh';
/** Adv5 P2-10d: __Host- prefix (Secure + Path=/ + no Domain) — a
 *  subdomain cannot plant a __Host- cookie for the parent host, so
 *  cookie-tossing a forged refresh token is impossible. Used
 *  whenever the cookie is Secure; local non-Secure dev keeps the
 *  legacy name (browsers reject __Host- without Secure). */
export const REFRESH_COOKIE_HOST_NAME = '__Host-dn_refresh';

/** Idle (inactivity) lifetime — OPT-IN ONLY, same pattern as the
 *  absolute cap below. Ahmed/ChatGPT decision (2026-12-14): no
 *  weekly/monthly inactivity logout for ANY role, admin included,
 *  so there is NO hard-coded default idle window (the former
 *  admin-30d / others-180d sliding expiry is retired). Unset /
 *  empty / 0 / invalid env = disabled (0): a session idle for any
 *  length of time still refreshes. An idle window exists only
 *  when explicitly configured via env (days):
 *  AUTH_IDLE_SESSION_DAYS_ADMIN for admin,
 *  AUTH_IDLE_SESSION_DAYS_CUSTOMER for every other role. When
 *  configured it slides: measured from lastUsedAt, extended by
 *  every successful rotation. */
export function refreshIdleMs(
  role: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const key =
    role === 'admin'
      ? 'AUTH_IDLE_SESSION_DAYS_ADMIN'
      : 'AUTH_IDLE_SESSION_DAYS_CUSTOMER';
  const raw = env[key]?.trim();
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n * 24 * 60 * 60 * 1000;
  }
  return 0;
}

/** Absolute session cap (opt-in only): Ahmed's rule is continuous
 *  login for EVERY role — including the owner (admin) — with no
 *  periodic password re-entry and no inactivity logout. So there
 *  is NO hard-coded default cap for any role: unset env = disabled
 *  (cap 0), exactly like the idle window above. A cap exists
 *  only when explicitly configured via env (days, 0/unset/empty =
 *  off): AUTH_ABSOLUTE_SESSION_DAYS_ADMIN for admin,
 *  AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER for every other role.
 *  Rotation, reuse detection, revocation and step-up are unaffected
 *  either way. */
export function absoluteSessionCapMs(
  role: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const key =
    role === 'admin'
      ? 'AUTH_ABSOLUTE_SESSION_DAYS_ADMIN'
      : 'AUTH_ABSOLUTE_SESSION_DAYS_CUSTOMER';
  const raw = env[key]?.trim();
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n * 24 * 60 * 60 * 1000;
  }
  return 0;
}
/** Effective session expiry to STORE at sign-in/rotation: the
 *  earlier of the opt-in idle window (from now) and the opt-in
 *  absolute cap (from session creation); the no-expiry sentinel
 *  when neither is configured. Returns null when already past a
 *  configured cap. */
export function sessionExpiry(
  role: string | null | undefined,
  createdAtMs: number,
  nowMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Date | null {
  const cap = absoluteSessionCapMs(role, env);
  const idle = refreshIdleMs(role, env);
  const deadlines: number[] = [];
  if (cap) {
    const hard = createdAtMs + cap;
    if (nowMs >= hard) return null;
    deadlines.push(hard);
  }
  if (idle) deadlines.push(nowMs + idle);
  if (!deadlines.length) return new Date(SESSION_NO_EXPIRY_AT.getTime());
  return new Date(Math.min(...deadlines));
}

/** Is this session expired BY POLICY at nowMs? This — not the
 *  stored expiresAt column alone — is the enforcement rule, so
 *  retiring the idle windows also revives rows stored under them:
 *  with idle and cap both unset (the default for every role) a
 *  session NEVER expires by age/inactivity, however old its
 *  createdAt/lastUsedAt/stored expiresAt are. Revocation,
 *  suspension, password change and reuse detection are separate
 *  checks and are unaffected. With an opt-in configured: cap is
 *  measured from createdAt, idle from lastUsedAt (falling back to
 *  createdAt, then to the stored expiry when neither is known). */
export function sessionPolicyExpired(
  role: string | null | undefined,
  sess: {
    createdAt?: Date | string | null;
    lastUsedAt?: Date | string | null;
    expiresAt?: Date | string | null;
  },
  nowMs: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const cap = absoluteSessionCapMs(role, env);
  const idle = refreshIdleMs(role, env);
  if (!cap && !idle) return false;
  const ms = (v: Date | string | null | undefined) => {
    if (v == null) return null;
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : null;
  };
  const created = ms(sess.createdAt);
  const lastUsed = ms(sess.lastUsedAt);
  if (cap && created !== null && nowMs >= created + cap) return true;
  if (idle) {
    const base = lastUsed ?? created;
    if (base !== null) return nowMs >= base + idle;
  }
  if (cap && created === null) {
    const stored = ms(sess.expiresAt);
    if (stored !== null) return nowMs >= stored;
  }
  return false;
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
  'auth.impersonate',
  'auth.sessions.revoke-all',
  'auth.logout-all',
  'admin.user.reset-password',
  'admin.user.sessions.revoke',
  'admin.user.disable',
  'admin.user.delete',
  'admin.role.assign',
  // auth/stepup-coverage: alternate-route audit closed the former
  // follow-ups — every route that reaches the same sensitive write
  // is gated at the service layer (sid-less/impersonation fails
  // closed), not only the canonical controller path.
  'admin.role.create',
  'admin.role.update',
  'admin.role.delete',
  'admin.user.grant',
  'admin.user.revoke',
  'admin.user.reactivate',
  'admin.user.identity-change',
  'admin.user.activate',
  'admin.employee.create',
  'admin.employee.status-change',
  'admin.employee.delete',
  'admin.employee.reset-password',
  'backup.create',
  'backup.download',
  'backup.delete',
  'owner.payment-details.change',
  'admin.config.write',
  'vendor.bank-details.change',
  'vendor.approve',
  'vendor.status',
  'vendor.active-toggle',
  'vendor.create-by-owner',
  'vendor.delete',
  'fees.vendor-terms',
  'fees.change-fees',
  'fees.grant-trial',
  'fees.category-tiers',
  'fees.delivery-fees',
  'fees.fee-matrix',
  'subscription.plan.create',
  'subscription.plan.update',
  'subscription.plan.delete',
  'subscription.create',
  'subscription.delete',
  'subscription.suspend',
  'subscription.cancel',
  'subscription.reactivate',
  'subscription.freeze',
  'subscription.extend-grace',
  'subscription.receipt.confirm',
  'subscription.receipt.reject',
  'subscription.cash-paid',
  'subscription.record-payment',
  'subscription.commission-cash-paid',
  'subscription.commission-delegate',
  'hosting.payment.initiate',
  'hosting.switch.request',
  'admin.seed-demo',
  'courier.approve',
  'courier.suspend',
  'courier.delete',
  'vendor.team.grant',
  // Company-courier permission set/remove (activity-owner only):
  // same sensitive class as vendor.team.grant, gated in people.
  'delivery_company.courier_permissions_set',
  'delivery_company.courier_removed',
] as const;
export const STEP_UP_TIER2_ACTIONS = [
  'auth.change-password',
  'admin.reset',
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
export function parseRefreshToken(
  token: unknown,
): { sessionId: string } | null {
  if (typeof token !== 'string') return null;
  const m =
    /^dnr\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{32,})$/.exec(
      token.trim(),
    );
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
  const family = /android/.test(ua)
    ? 'android'
    : /iphone|ipad|ios/.test(ua)
      ? 'ios'
      : /windows/.test(ua)
        ? 'windows'
        : /macintosh|mac os/.test(ua)
          ? 'macos'
          : /linux/.test(ua)
            ? 'linux'
            : 'other';
  const browser = /edg\//.test(ua)
    ? 'edge'
    : /chrome|crios/.test(ua)
      ? 'chrome'
      : /firefox|fxios/.test(ua)
        ? 'firefox'
        : /safari/.test(ua)
          ? 'safari'
          : 'other';
  return crypto
    .createHash('sha256')
    .update(`${family}|${browser}|${isMobileClient(ctx) ? 'mobile' : 'web'}`)
    .digest('hex')
    .slice(0, 32);
}
export function ipHash(ip?: string | null): string | null {
  if (!ip) return null;
  // /24 (v4) bucket: carrier NAT churn inside a block is not risk.
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(ip.trim());
  const bucket = v4
    ? `${v4[1]}.0/24`
    : ip.trim().split(':').slice(0, 4).join(':');
  return crypto.createHash('sha256').update(bucket).digest('hex').slice(0, 32);
}
export function deviceLabel(ctx?: RequestContext | null): string {
  const given = String(ctx?.deviceLabel ?? '')
    .trim()
    .slice(0, 80);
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
/** Browsers cap cookie lifetime (Chrome: 400 days from set), so a
 *  no-expiry session still gets at most this Max-Age; every
 *  login/refresh re-issues the cookie, sliding that browser cap.
 *  Sending the raw sentinel distance (~8000 years) would overflow
 *  some cookie parsers instead of being clamped. */
export const REFRESH_COOKIE_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
export function refreshCookieOptions(
  env: NodeJS.ProcessEnv = process.env,
  maxAgeMs: number = REFRESH_COOKIE_MAX_AGE_MS,
): {
  httpOnly: true;
  secure: boolean;
  sameSite: 'none' | 'lax' | 'strict';
  partitioned: boolean;
  path: string;
  maxAge: number;
} {
  const raw = String(env.AUTH_COOKIE_SAMESITE ?? '')
    .trim()
    .toLowerCase();
  const local =
    env.NODE_ENV === 'development' ||
    env.NODE_ENV === 'test' ||
    env.LOCAL_DEV === 'true';
  const sameSite =
    raw === 'lax' || raw === 'strict' || raw === 'none'
      ? raw
      : local
        ? 'lax'
        : 'none';
  const secure = sameSite === 'none' ? true : !local;
  return {
    httpOnly: true,
    secure,
    sameSite,
    partitioned: sameSite === 'none',
    // Only ever sent to /auth/* (refresh, logout) — never attached to
    // ordinary API calls, which use the Bearer access token.
    // __Host- requires Path=/; legacy local cookie stays /auth.
    path: secure ? '/' : '/auth',
    maxAge: Math.max(0, Math.min(maxAgeMs, REFRESH_COOKIE_MAX_AGE_MS)),
  };
}
export function serializeRefreshCookie(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
  maxAgeMs?: number,
): string {
  const o = refreshCookieOptions(env, maxAgeMs);
  const parts = [
    `${o.secure ? REFRESH_COOKIE_HOST_NAME : REFRESH_COOKIE_NAME}=${encodeURIComponent(value)}`,
    `Path=${o.path}`,
    `Max-Age=${Math.floor(o.maxAge / 1000)}`,
    'HttpOnly',
    `SameSite=${o.sameSite[0].toUpperCase()}${o.sameSite.slice(1)}`,
  ];
  if (o.secure) parts.push('Secure');
  if (o.partitioned) parts.push('Partitioned');
  return parts.join('; ');
}
export function clearRefreshCookie(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  // Clear BOTH the __Host- cookie and any legacy dn_refresh at
  // Path=/auth from an older build (or planted by a subdomain).
  const legacy = `${REFRESH_COOKIE_NAME}=; Path=/auth; Max-Age=0; HttpOnly; SameSite=Lax`;
  const cur = serializeRefreshCookie('', env, 0);
  return cur.startsWith(REFRESH_COOKIE_NAME + '=') ? [cur] : [cur, legacy];
}
/** Set-Cookie values delivering a fresh refresh token: the new
 *  cookie plus clearing any legacy-name cookie so a planted/old
 *  value can never shadow it. */
export function refreshCookieHeaders(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
  maxAgeMs?: number,
): string[] {
  const cur = serializeRefreshCookie(value, env, maxAgeMs);
  if (cur.startsWith(REFRESH_COOKIE_NAME + '=')) return [cur];
  return [
    cur,
    `${REFRESH_COOKIE_NAME}=; Path=/auth; Max-Age=0; HttpOnly; SameSite=Lax`,
  ];
}
export function readRefreshCookie(
  cookieHeader: string | undefined | null,
): string | null {
  if (!cookieHeader) return null;
  // Adv5 P2-10d: prefer the __Host- cookie (unplantable by a
  // subdomain); fall back to the legacy name for pre-upgrade
  // sessions / local dev. Within a name, first occurrence wins.
  let legacy: string | null = null;
  for (const part of String(cookieHeader).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (name !== REFRESH_COOKIE_HOST_NAME && name !== REFRESH_COOKIE_NAME)
      continue;
    let val: string | null = null;
    try {
      val = decodeURIComponent(part.slice(i + 1).trim()) || null;
    } catch {
      val = null;
    }
    if (name === REFRESH_COOKIE_HOST_NAME) return val;
    if (legacy === null) legacy = val;
  }
  return legacy;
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
