// Shared auth helpers: JWT guard, role guard, current-user decorator.
// NOTE (Ahmed 2026-11-25 20:13): roles are NOT exclusive — a vendor may also
// act as a customer. So order/booking creation is open to ANY authenticated
// active user; role checks only gate admin/vendor-owner/courier-owner scopes.
import {
  Injectable,
  CanActivate,
  ExecutionContext,
  SetMetadata,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector, ModuleRef } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { createParamDecorator } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { Role } from './entities';
import { User, Employee, AuthSession, LogoutNonce } from './entities';
import { sessionPolicyExpired } from './auth/session-policy';
import { hashLogoutNonce } from './auth/logout-nonce';
import { effectiveAccountStatus } from './grant-duration';
import { accountStatusLoginMessageAr } from './account-suspension';
import { isPlatformOwnerIdentity } from './platform-owner';
import { normalizePathForRateLimit } from './rate-limit-window';

export const ROLES_KEY = 'roles';
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export interface JwtPayload {
  sub: string;
  phone: string | null;
  role: Role;
  /** R56 (NEW-3) — token version at sign time; the guard compares it
   *  against the user's live User.tokenVersion. Absent on tokens issued
   *  before this change, which count as version 0. */
  tv?: number;
  /** Session binding claims (D2, 2026-11-28) — the employee record and the
   *  primary owned vendor, so a token issued at login already carries
   *  them; /auth/me re-resolves them live from the DB (source of truth). */
  employeeId?: string | null;
  vendorId?: string | null;
  /** تدقيق أمني 2026-12-12 — جلسة انتحال (المالك يتصرف كموظف):
   *  موسومة وقصيرة العمر (30 دقيقة)، والحارس يمنعها من إجراءات
   *  الحساب الحساسة. impBy = معرّف المالك المنتحِل. */
  imp?: boolean;
  impBy?: string;
  /** Fix D: impersonation is bound to the OWNER's live registry
   *  session (impSid) and tokenVersion at mint (impTv). Owner
   *  logout-all / password change (tv bump), per-device revoke of
   *  that sid, or owner disable therefore kill the imp token on
   *  the next request — no ≤10-min residual window. Tokens minted
   *  before this binding (no impSid/impTv) fail closed. */
  impSid?: string;
  impTv?: number;
  /** JWT expiry (seconds) — bounds impersonation SSE streams. */
  exp?: number;
  /** Continuous sessions (2026-12-13): typ='access' + sid = the
   *  auth_sessions registry row, checked on every request. Tokens
   *  without sid (pre-policy 30-day/no-exp tokens) are rejected —
   *  one fresh sign-in mints a continuous session. auth_time = last
   *  password/step-up proof (epoch ms) for sensitive-action gates. */
  typ?: string;
  sid?: string;
  fam?: string;
  auth_time?: number;
  /** OFF-02 — per-session revocation nonce. When present, the guard
   *  requires a live logout_nonces row for its hash (one row per
   *  mint); a revoked/missing row is a 401, so completing an offline
   *  logout kills exactly that device's token. Absent on legacy and
   *  impersonation tokens, which keep the pre-registry behaviour
   *  (OFF-18 rollout tail). */
  lo?: string;
}
export interface AuthedUser extends JwtPayload {
  id: string;
}

/** Express request shape the guards read/write (explicit, no `any`). */
interface GuardRequest {
  headers?: { authorization?: string };
  path?: string;
  url?: string;
  method?: string;
  user?: AuthedUser;
  __dnSession?: GuardAuthRows['session'];
  __dnStrictAuth?: boolean;
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthedUser => {
    const req = ctx.switchToHttp().getRequest<GuardRequest>();
    return req.user as AuthedUser;
  },
);

/** R35 (S11-D-02 / D-03 / D-01) — the guard used to verify the JWT
 *  signature ONLY, so a token stayed fully valid for 30 days after a
 *  suspension, after a forced temp-password reset, and for a phone
 *  account that had never activated at all. It now consults the DB on
 *  every guarded request (one indexed user lookup + one employee
 *  lookup) and rejects:
 *  - unknown / non-active user rows (suspended or deleted accounts)
 *  - a suspended linked employee record (employee accountStatus)
 *  - unactivated accounts (neither emailVerified nor phoneVerified;
 *    the owner role is exempt — Ahmed's own account is verified by
 *    construction and must never lock itself out)
 *  - mustChangePassword accounts on every endpoint EXCEPT the
 *    forced-change endpoint itself plus the two read-only identity
 *    reads (GET /auth/me, GET /auth/permissions) the login flow needs
 *    to render the change-password screen.
 *  The DataSource is resolved lazily via ModuleRef (strict:false) so
 *  the guard works in every module that uses it, including modules
 *  that do not import TypeOrmModule themselves. */
const AUTH_ALLOWLIST = [
  { method: 'POST', path: '/auth/change-password' },
  { method: 'POST', path: '/auth/logout' },
  { method: 'POST', path: '/auth/step-up' },
  { method: 'GET', path: '/auth/me' },
  { method: 'GET', path: '/auth/permissions' },
  { method: 'GET', path: '/auth/sessions' },
];

/** OFF-02 — is this token's per-session nonce row still live?
 *  Shared by the strict and optional guards so a revoked session
 *  cannot read member data through a public/optional endpoint. */
function loRowLive(
  row: {
    userId: string;
    sessionId?: string | null;
    revokedAt?: unknown;
  } | null,
  payload: JwtPayload,
): boolean {
  // Sid-primary binding: a nonce minted for one auth session must
  // not validate a token naming another. NULL sessionId = pre-merge
  // mint (its token has no sid and the strict guard already rejects
  // it; the optional guard keeps the legacy lo-only behaviour).
  return (
    !!row &&
    row.userId === payload.sub &&
    !row.revokedAt &&
    (!row.sessionId || !payload.sid || row.sessionId === payload.sid)
  );
}

async function loSessionLive(
  ds: DataSource,
  payload: JwtPayload,
): Promise<boolean> {
  const row = await ds.getRepository(LogoutNonce).findOne({
    where: { nonceHash: hashLogoutNonce(String(payload.lo)) },
    select: { id: true, userId: true, sessionId: true, revokedAt: true },
  });
  return loRowLive(row, payload);
}

const GUARD_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GuardAuthRows {
  user: {
    id: string;
    status: string;
    statusExpiresAt?: Date | string | null;
    tokenVersion: number;
    mustChangePassword: boolean;
    role: Role;
    emailVerified: boolean;
    phoneVerified: boolean;
    phone: string | null;
  } | null;
  session: {
    id: string;
    userId: string;
    revokedAt: Date | null;
    expiresAt: Date;
    stepUpRequired?: boolean;
    authTimeAt?: Date | null;
    createdAt: Date;
    lastUsedAt: Date | null;
    /** Fix D: tokenVersion the session was minted under (null =
     *  pre-migration row, backfilled by the migration). */
    tokenVersion?: number | null;
  } | null;
  /** null when the token carries no `lo` claim (no check applies). */
  loLive: boolean | null;
  /** Fix D: impersonating owner + his bound session (imp only). */
  impersonator?: {
    id: string;
    status: string;
    role: Role;
    email?: string | null;
    tokenVersion: number;
  } | null;
  impSession?: GuardAuthRows['session'];
}

/** Fix D — an impersonation token lives only while its binding
 *  does: owner exists, is the active platform admin, his
 *  tokenVersion still equals impTv (logout-all / password change
 *  / admin revoke-all move it), and the exact owner session named
 *  by impSid is still live (per-device revoke kills it). Missing
 *  claims (pre-fix token) fail closed. */
export function impersonationLive(
  payload: JwtPayload,
  gate: GuardAuthRows,
): boolean {
  if (!payload.impBy || !payload.impSid || typeof payload.impTv !== 'number')
    return false;
  const owner = gate.impersonator;
  const sess = gate.impSession;
  return (
    !!owner &&
    owner.id === payload.impBy &&
    owner.status === 'active' &&
    // Adversarial audit2 (2026-12-21): act-as is the Platform
    // Owner identity alone — an imp token minted by (or for) a
    // second admin dies here even if it predates the mint fix.
    isPlatformOwnerIdentity(owner) &&
    (owner.tokenVersion ?? 0) === payload.impTv &&
    !!sess &&
    sess.id === payload.impSid &&
    sess.userId === payload.impBy &&
    !sess.revokedAt &&
    !sessionPolicyExpired(owner.role, sess)
  );
}

/** One row of the loadGuardAuthRows join query (column aliases as
 *  selected below; LEFT JOIN sides are null when unmatched). */
interface GuardAuthQueryRow {
  u_id: string;
  u_status: string;
  u_statusExpiresAt: Date | string | null;
  u_tokenVersion: number;
  u_mustChangePassword: boolean;
  u_role: Role;
  u_emailVerified: boolean;
  u_phoneVerified: boolean;
  u_phone: string | null;
  s_id: string | null;
  s_userId: string;
  s_revokedAt: Date | null;
  s_expiresAt: Date;
  s_stepUpRequired: boolean;
  s_authTimeAt: Date | null;
  s_createdAt: Date;
  s_lastUsedAt: Date | null;
  s_tokenVersion: number | null;
  iu_id: string | null;
  iu_status: string;
  iu_role: Role;
  iu_email: string | null;
  iu_tokenVersion: number;
  imps_id: string | null;
  imps_userId: string;
  imps_revokedAt: Date | null;
  imps_expiresAt: Date;
  imps_createdAt: Date;
  imps_lastUsedAt: Date | null;
  n_id: string | null;
  n_userId: string;
  n_sessionId: string | null;
  n_revokedAt: Date | null;
}

/** PHASE3-PERF — the guard's three point lookups (user, auth session,
 *  logout nonce) were three sequential round trips on EVERY guarded
 *  or optional-auth request. One LEFT JOIN query returns the same
 *  gate columns in one round trip on one pool connection; callers
 *  evaluate the checks in the exact same order with the exact same
 *  messages. Session/nonce joins are PK / unique-hash lookups, so
 *  the join can never fan out. A non-UUID sub/sid can match no row
 *  (and must never reach Postgres as a uuid cast): it resolves to
 *  user/session null, which both guards already reject / treat as
 *  guest. Fake-DataSource unit specs without .query keep the
 *  repository path below, unchanged. */
export async function loadGuardAuthRows(
  ds: DataSource,
  payload: JwtPayload,
): Promise<GuardAuthRows> {
  const sid =
    !payload.imp && payload.sid && GUARD_UUID_RE.test(payload.sid)
      ? payload.sid
      : null;
  const impBy =
    payload.imp && payload.impBy && GUARD_UUID_RE.test(payload.impBy)
      ? payload.impBy
      : null;
  const impSid =
    payload.imp && payload.impSid && GUARD_UUID_RE.test(payload.impSid)
      ? payload.impSid
      : null;
  // Real TypeORM DataSource only: fake-DS unit specs stub .query for
  // other statements (returning [] for unknown SQL) and must keep
  // the repository path — driver/options are the real-DS markers.
  if (typeof ds.query === 'function' && ds.driver && ds.options) {
    if (!GUARD_UUID_RE.test(String(payload.sub ?? ''))) {
      return { user: null, session: null, loLive: payload.lo ? false : null };
    }
    const rows = await ds.query<GuardAuthQueryRow[]>(
      `SELECT u.id AS "u_id", u.status AS "u_status",
              u."statusExpiresAt" AS "u_statusExpiresAt",
              u."tokenVersion" AS "u_tokenVersion",
              u."mustChangePassword" AS "u_mustChangePassword",
              u.role AS "u_role", u."emailVerified" AS "u_emailVerified",
              u."phoneVerified" AS "u_phoneVerified", u.phone AS "u_phone",
              s.id AS "s_id", s."userId" AS "s_userId",
              s."revokedAt" AS "s_revokedAt", s."expiresAt" AS "s_expiresAt",
              s."stepUpRequired" AS "s_stepUpRequired",
              s."authTimeAt" AS "s_authTimeAt", s."createdAt" AS "s_createdAt",
              s."lastUsedAt" AS "s_lastUsedAt", s."tokenVersion" AS "s_tokenVersion",
              iu.id AS "iu_id", iu.status AS "iu_status", iu.role AS "iu_role",
              iu.email AS "iu_email",
              iu."tokenVersion" AS "iu_tokenVersion",
              imps.id AS "imps_id", imps."userId" AS "imps_userId",
              imps."revokedAt" AS "imps_revokedAt", imps."expiresAt" AS "imps_expiresAt",
              imps."createdAt" AS "imps_createdAt", imps."lastUsedAt" AS "imps_lastUsedAt",
              n.id AS "n_id", n."userId" AS "n_userId",
              n."sessionId" AS "n_sessionId", n."revokedAt" AS "n_revokedAt"
         FROM users u
         LEFT JOIN auth_sessions s ON s.id = $2::uuid
         LEFT JOIN logout_nonces n ON n."nonceHash" = $3
         LEFT JOIN users iu ON iu.id = $4::uuid
         LEFT JOIN auth_sessions imps ON imps.id = $5::uuid
        WHERE u.id = $1::uuid`,
      [
        payload.sub,
        sid,
        payload.lo ? hashLogoutNonce(String(payload.lo)) : null,
        impBy,
        impSid,
      ],
    );
    const r = rows[0];
    if (!r)
      return { user: null, session: null, loLive: payload.lo ? false : null };
    return {
      user: {
        id: r.u_id,
        status: r.u_status,
        statusExpiresAt: r.u_statusExpiresAt ?? null,
        tokenVersion: r.u_tokenVersion,
        mustChangePassword: r.u_mustChangePassword,
        role: r.u_role,
        emailVerified: r.u_emailVerified,
        phoneVerified: r.u_phoneVerified,
        phone: r.u_phone ?? null,
      },
      session: r.s_id
        ? {
            id: r.s_id,
            userId: r.s_userId,
            revokedAt: r.s_revokedAt,
            expiresAt: r.s_expiresAt,
            stepUpRequired: r.s_stepUpRequired,
            authTimeAt: r.s_authTimeAt,
            createdAt: r.s_createdAt,
            lastUsedAt: r.s_lastUsedAt,
            tokenVersion: r.s_tokenVersion ?? null,
          }
        : null,
      impersonator: r.iu_id
        ? {
            id: r.iu_id,
            status: r.iu_status,
            role: r.iu_role,
            email: r.iu_email ?? null,
            tokenVersion: r.iu_tokenVersion,
          }
        : null,
      impSession: r.imps_id
        ? {
            id: r.imps_id,
            userId: r.imps_userId,
            revokedAt: r.imps_revokedAt,
            expiresAt: r.imps_expiresAt,
            createdAt: r.imps_createdAt,
            lastUsedAt: r.imps_lastUsedAt,
          }
        : null,
      loLive: payload.lo
        ? loRowLive(
            r.n_id
              ? {
                  userId: r.n_userId,
                  sessionId: r.n_sessionId,
                  revokedAt: r.n_revokedAt,
                }
              : null,
            payload,
          )
        : null,
    };
  }
  const user = (await ds.getRepository(User).findOne({
    where: { id: payload.sub },
    select: {
      id: true,
      status: true,
      statusExpiresAt: true,
      tokenVersion: true,
      mustChangePassword: true,
      role: true,
      emailVerified: true,
      phoneVerified: true,
      phone: true,
    },
  })) as GuardAuthRows['user'];
  let session: GuardAuthRows['session'] = null;
  if (!payload.imp && payload.typ === 'access' && payload.sid) {
    session = (await ds.getRepository(AuthSession).findOne({
      where: { id: payload.sid },
      select: {
        id: true,
        userId: true,
        revokedAt: true,
        expiresAt: true,
        stepUpRequired: true,
        authTimeAt: true,
        createdAt: true,
        lastUsedAt: true,
        tokenVersion: true,
      },
    })) as GuardAuthRows['session'];
  }
  let impersonator: GuardAuthRows['impersonator'] = null;
  let impSession: GuardAuthRows['impSession'] = null;
  if (payload.imp && payload.impBy) {
    impersonator = await ds.getRepository(User).findOne({
      where: { id: payload.impBy },
      select: {
        id: true,
        status: true,
        role: true,
        email: true,
        tokenVersion: true,
      },
    });
    if (payload.impSid) {
      impSession = (await ds.getRepository(AuthSession).findOne({
        where: { id: payload.impSid },
        select: {
          id: true,
          userId: true,
          revokedAt: true,
          expiresAt: true,
          createdAt: true,
          lastUsedAt: true,
        },
      })) as GuardAuthRows['impSession'];
    }
  }
  const loLive = payload.lo ? await loSessionLive(ds, payload) : null;
  return {
    user: user ?? null,
    session: session ?? null,
    loLive,
    impersonator,
    impSession,
  };
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private ds: DataSource | null = null;
  constructor(
    private jwt: JwtService,
    private reflector: Reflector,
    private moduleRef: ModuleRef,
  ) {}
  private dataSource(): DataSource {
    if (!this.ds) this.ds = this.moduleRef.get(DataSource, { strict: false });
    return this.ds as DataSource;
  }
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<GuardRequest>();
    const auth = req.headers?.authorization;
    if (!auth?.startsWith('Bearer '))
      throw new UnauthorizedException('لازم تسجّل دخولك الأول');
    let payload: JwtPayload;
    try {
      payload = this.jwt.verify<JwtPayload>(auth.slice(7), {
        algorithms: ['HS256'],
      });
    } catch {
      // R62 (D4) — sessions never expire (R59): a token can be invalid
      // or revoked, never expired.
      throw new UnauthorizedException('جلستك انتهت — سجّل دخولك مرة أخرى');
    }
    // Adversarial audit2+3 (2026-12-21): Express routing is
    // case-insensitive and non-strict, so /AUTH/CHANGE-PASSWORD,
    // /auth/logout/ (trailing slash), //auth/logout, ;param and
    // encoded/dot-segment spellings all reach the same handler
    // while a case-only normalisation + endsWith deny-list missed
    // them (audit3 P1: imp token could central-revoke the
    // employee via POST /auth/logout/). Normalise ONCE with the
    // same canonicaliser the rate limiter uses, and compare by
    // EQUALITY — never endsWith, which also matched unrelated
    // suffix routes.
    const path = normalizePathForRateLimit(String(req.path ?? req.url ?? ''));
    const method = String(req.method ?? '').toUpperCase();
    const allowlisted = AUTH_ALLOWLIST.some(
      (a) => a.method === method && path === a.path,
    );
    // جلسة الانتحال لشغل الموظف بس: لا تغيير كلمة مرور، لا خروج
    // (كان هيبطل جلسات الموظف الحقيقية)، لا تعديل بيانات حسابه،
    // لا ربط/فك أجهزة إشعارات، ولا انتحال متسلسل.
    if (payload.imp) {
      const denied =
        [
          ['POST', '/auth/change-password'],
          ['POST', '/auth/logout'],
          ['POST', '/auth/impersonate'],
          ['PATCH', '/auth/me'],
          ['POST', '/auth/step-up'],
          ['POST', '/auth/sessions/revoke-all'],
          // Adv5-sec P2-1: phone-claim object/finalize rebinds the
          // employee's login identity — same class as PATCH
          // /auth/me, never under impersonation (recorded as him).
          ['POST', '/auth/phone-claim/object'],
          ['POST', '/auth/phone-claim/finalize'],
          ['POST', '/push/subscriptions'],
          ['DELETE', '/push/subscriptions'],
          ['POST', '/push/test'],
          // Notify-extra P2-5: impersonation must not enumerate the
          // employee's push devices (endpoints/userAgents) nor
          // delete/mark-read his bell, nor change his channel prefs.
          ['GET', '/push/subscriptions'],
          ['GET', '/push/preferences'],
          ['PUT', '/push/preferences'],
          ['DELETE', '/notifications'],
          ['POST', '/notifications/read-all'],
          // Adv5 P1-4: personal identity/consent actions — objecting
          // to / finalising a phone claim and accepting/rejecting a
          // team invitation are the employee's own decisions, never
          // the impersonating owner's.
          ['POST', '/auth/phone-claim/object'],
          ['POST', '/auth/phone-claim/finalize'],
        ].some(([m, p]) => m === method && path === p) ||
        (method === 'DELETE' && path.startsWith('/notifications/')) ||
        (method === 'POST' && /^\/notifications\/[^/]+\/read$/.test(path)) ||
        (method === 'POST' &&
          /^\/team-invitations\/[^/]+\/(accept|reject)$/.test(path)) ||
        // Phase2 track B: impersonation must not enumerate or revoke
        // the employee's real device sessions either. Segment-
        // bounded prefix on the NORMALISED path (not includes,
        // which an unrelated /x/auth/sessions suffix also matched,
        // and not bare startsWith, which /auth/sessionsx matched).
        path === '/auth/sessions' ||
        path.startsWith('/auth/sessions/');
      if (denied) {
        throw new ForbiddenException(
          'الإجراء ده مش متاح في وضع «تصرّف كموظف» — ارجع لوضع المالك الأول',
        );
      }
    }
    // DB session check — fail closed if the user row is gone.
    const ds = this.dataSource();
    // Audit-arch: gate columns only (never passwordHash).
    // PHASE3-PERF: user + session + logout-nonce in ONE join query
    // (loadGuardAuthRows); checks below keep their order/messages.
    const gate = await loadGuardAuthRows(ds, payload);
    const u = gate.user;
    if (!u) throw new UnauthorizedException('الحساب ده لم يعد موجودًا');
    // إيقاف لمدة خلصت = نشط تاني؛ والرسالة عربية عامة (كانت
    // الحالة الخام بالإنجليزية بتظهر للمستخدم).
    if (effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active') {
      throw new UnauthorizedException(accountStatusLoginMessageAr(u.status));
    }
    // R56 (NEW-3) — logout revocation: the token's version must match
    // the user's live tokenVersion, which POST /auth/logout increments.
    // A token without `tv` (issued before this change) counts as 0, so
    // pre-existing sessions survive the deploy and are still killed by
    // their next logout (0 != 1 after the bump). This is the same DB
    // lookup the guard already does on every request — no extra query.
    if ((payload.tv ?? 0) !== (u.tokenVersion ?? 0)) {
      throw new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
    }
    // Continuous sessions: a non-impersonation access token must name
    // a live registry session. This is what makes per-device revoke /
    // admin disable / password change / reuse detection take effect
    // immediately instead of at the old 30-day expiry, and it retires
    // legacy no-sid tokens (one fresh sign-in, then continuous).
    if (payload.imp) {
      // Fix D: bound to the owner's live session + tokenVersion.
      if (!impersonationLive(payload, gate)) {
        throw new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
      }
    } else {
      if (payload.typ !== 'access' || !payload.sid) {
        throw new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
      }
      const sess = gate.session;
      // Policy expiry, not the stored column alone: idle+cap unset
      // (default, every role) = no inactivity/age logout, even for
      // a legacy row stored under the retired 30d/180d windows.
      if (
        !sess ||
        sess.userId !== u.id ||
        sess.revokedAt ||
        sessionPolicyExpired(u.role, sess) ||
        // Fix D: a session minted under an older tokenVersion
        // (login racing a central revoke) is dead even if the
        // revoke snapshot missed its row. Null = pre-migration
        // row (migration backfills; see fix-D migration).
        (sess.tokenVersion != null &&
          sess.tokenVersion !== (u.tokenVersion ?? 0))
      ) {
        throw new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
      }
      req.__dnSession = sess;
    }
    // OFF-02 — per-session revocation: an `lo` token is only as live
    // as its registry row. Completing an offline logout stamps
    // revokedAt on that row alone (no tokenVersion bump), so this
    // check is what rejects the copied token after reconnect while
    // the user's other devices stay signed in. One indexed lookup
    // by unique hash, only for lo tokens. A missing table/row fails
    // closed (migration-before-code is the documented rollout).
    if (payload.lo && !gate.loLive) {
      throw new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
    }
    // Unified login: the employees row NO LONGER gates the session.
    // A suspended/terminated record binds no employee session
    // (sessionBinding returns employee:null), so the person simply
    // continues as whatever else they are — vendor/customer, roles
    // are NOT exclusive — and lands as a plain customer when there
    // is no other link. The old check 401'd every authenticated
    // request for anyone holding a non-active record, which made
    // "still sign in as that role" impossible. The User.status
    // check above stays the account gate; a terminated employee
    // holds only his underlying role's permissions, so every
    // employee/admin endpoint still 403s for him.
    if (u.mustChangePassword && !allowlisted) {
      throw new ForbiddenException('لازم تغيّر كلمة المرور المؤقتة الأول');
    }
    // Unified login: an ACTIVE employee record vouches for the
    // account at the activation gate too (mirrors login() /
    // loginEmail() — owner-created employee accounts never went
    // through the 6-digit flow). The extra lookup runs ONLY for
    // unverified users, i.e. the exceptional path, never for a
    // normal verified session. A suspended/terminated record never
    // vouches.
    if (
      !allowlisted &&
      u.role !== 'admin' &&
      !u.emailVerified &&
      !u.phoneVerified
    ) {
      const emp = await ds.getRepository(Employee).findOne({
        where: { userId: u.id },
        select: { id: true, accountStatus: true },
      });
      if (!emp || emp.accountStatus !== 'active') {
        throw new ForbiddenException(
          'حسابك لسه مش مفعّل — كمّل كود التفعيل المكوّن من 6 أرقام الأول',
        );
      }
    }
    // Ultimate-security: role/phone from DB, never stale JWT claims.
    // Tokens do not expire (R59), so a demoted admin/vendor keeping the
    // old claim would retain service-layer admin checks forever; the
    // OptionalJwtGuard already re-reads role — mirror it here.
    req.user = {
      ...payload,
      id: payload.sub,
      role: u.role,
      phone: u.phone ?? null,
    };
    // Audit-frontend-deep: mark STRICT-authenticated requests so the
    // private-photo signer (uploads) can tell a guarded, scoped read
    // apart from a public/optional read that merely carries an
    // Authorization header (valid or not). OptionalJwtGuard must
    // never set this — public reads never legitimately carry
    // rx/receipt photos, so they must never get signed URLs.
    req.__dnStrictAuth = true;
    return true;
  }
}

/** Optional auth: sets req.user when a valid Bearer token is present,
 *  leaves it undefined for guests — never throws. Used by public reads
 *  that show MORE to the owner/admin (e.g. GET /vendors/:id returns full
 *  payment details only to the owner/admin, method names to everyone).
 *  تدقيق 2026-12-11: الحارس كان بيتحقق من توقيع JWT بس، فتوكن ملغي
 *  (logout/tokenVersion) أو حساب موقوف أو كلمة مرور مؤقتة لسه ما
 *  اتغيرتش كان بيفتح بيانات المسجلين (أرقام باحثين/إعلانات، منتجات
 *  غير معتمدة، تفاصيل دفع المالك) رغم إن JwtAuthGuard بيرفضه.
 *  دلوقتي نفس فحوص قاعدة البيانات بتاعة JwtAuthGuard، بس أي فشل =
 *  ضيف بدل 401 (القراءة العامة تفضل شغالة)، والدور بييجي من قاعدة
 *  البيانات مش من التوكن (توكن قديم بدور admin لحساب اتخفض ما
 *  يفتحش قراءات المالك). */
@Injectable()
export class OptionalJwtGuard implements CanActivate {
  private ds: DataSource | null = null;
  constructor(
    private jwt: JwtService,
    private moduleRef: ModuleRef,
  ) {}
  private dataSource(): DataSource {
    if (!this.ds) this.ds = this.moduleRef.get(DataSource, { strict: false });
    return this.ds as DataSource;
  }
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<GuardRequest>();
    const auth = req.headers?.authorization;
    if (auth?.startsWith('Bearer ')) {
      try {
        const payload = this.jwt.verify<JwtPayload>(auth.slice(7), {
          algorithms: ['HS256'],
        });
        const ds = this.dataSource();
        // PHASE3-PERF: one join query for user+session+nonce.
        const gate = await loadGuardAuthRows(ds, payload);
        const u = gate.user;
        let sessionOk = payload.imp ? impersonationLive(payload, gate) : false;
        if (!payload.imp && payload.typ === 'access' && payload.sid) {
          const sess = gate.session;
          sessionOk =
            !!sess &&
            sess.userId === payload.sub &&
            !sess.revokedAt &&
            !sessionPolicyExpired(u?.role, sess) &&
            (sess.tokenVersion == null ||
              sess.tokenVersion === (u?.tokenVersion ?? 0));
        }
        if (
          u &&
          effectiveAccountStatus(u.status, u.statusExpiresAt) === 'active' &&
          sessionOk &&
          (payload.tv ?? 0) === (u.tokenVersion ?? 0) &&
          (!payload.lo || gate.loLive) &&
          !u.mustChangePassword
        ) {
          let vouched =
            u.role === 'admin' || u.emailVerified || u.phoneVerified;
          if (!vouched) {
            const emp = await ds.getRepository(Employee).findOne({
              where: { userId: u.id },
              select: { id: true, accountStatus: true },
            });
            vouched = !!emp && emp.accountStatus === 'active';
          }
          if (vouched) {
            req.user = {
              ...payload,
              id: payload.sub,
              role: u.role,
              phone: u.phone,
            };
          }
        }
      } catch {
        /* invalid/revoked token or DB hiccup -> treat as guest */
      }
    }
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!roles?.length) return true;
    const user = ctx.switchToHttp().getRequest<GuardRequest>().user;
    if (!user || !roles.includes(user.role)) {
      throw new ForbiddenException('دورك لا يسمح بالإجراء ده');
    }
    return true;
  }
}

/** Standard error body helper — every error returns { statusCode, message, error }. */
export function err(message: string, statusCode = 400) {
  const e: Error & { statusCode?: number } = new Error(message);
  e.statusCode = statusCode;
  return e;
}

/** App calendar dates — Africa/Cairo (pinned in main.ts). All «today» /
 *  day-string derivations MUST go through dayStr() (local getters),
 *  NEVER toISOString() (UTC): a record created at 01:30 Cairo is
 *  22:30 UTC the day before, so UTC dates read as «yesterday» for
 *  three hours every night and every from/to + startsAt + ad-window
 *  check against «today» breaks. (Fix round 14 merge, 2026-11-30:
 *  F2/R18/D-ADS/B6-vendor-search all failed 00:00–03:00 local.) */
export function dayStr(d: Date | string | null | undefined): string | null {
  if (d == null) return null;
  if (typeof d === 'string') {
    if (d.length > 10 && d.includes('T')) return dayStr(new Date(d));
    return d.slice(0, 10);
  }
  if (d instanceof Date) {
    if (isNaN(d.getTime())) return null;
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  return String(d).slice(0, 10);
}
/** Start / end instants of a YYYY-MM-DD calendar day in the app TZ. */
export function dayStart(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
export function dayEnd(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999);
}

/** R35 (D-06/D-16) — calendar-month billing: ONE definition of the
 *  subscription period end, shared by every endsAt assignment (terms
 *  creation, createSubscription, reactivateVendor, markCashPaid) and by
 *  the daily scheduler. Dues are calendar-month based (due on the 1st),
 *  so a period ALWAYS ends on the last day of its calendar month —
 *  never on an anniversary date (the old `setMonth(+1)` rolled an
 *  31-Jan start to 3-Mar and made endsAt disagree with the dues math).
 *  النموذج المتدحرج (أحمد 2026-12-09): دفعات الاشتراك المؤكدة صارت
 *  تُفعّل شهرًا من لحظة التأكيد (addCalendarMonth) — فالـ endsAt بعد
 *  الدفع هو نهاية النافذة المتدحرجة، لا آخر الشهر التقويمي؛ أما
 *  حساب المتأخرات (owedMonths) فيبقى تقويميًا لدفاتر المالك.
 *  The implementations live in ./calendar (dependency-free, so the
 *  pure subscription math can import them under jest); re-exported
 *  here so existing callers keep importing from '../common'. */
export {
  monthKey,
  monthBoundsOf,
  endOfCalendarMonth,
  endOfCalendarMonthShifted,
  shiftMonthKey,
  dayStrInTz,
  addCalendarMonth,
  addCalendarDays,
  calendarDayDiff,
  cairoDayStr,
  cairoDayStartInstant,
  nextCairoMidnight,
  msUntilNextCairoMidnight,
} from './calendar';

/** R64 (D0) — الحسابات المحمية من الحذف نهائيًا (تعليم صريح من أحمد،
 *  2026-12-06): حسابات أحمد نفسه، لا يجوز للمالك نفسه حذفها — لا
 *  بالخطأ ولا عمدًا. حارس واحد مشترك تستدعيه كل مسارات الحذف
 *  (deleteUser / deleteCourier)؛ السيرفر هو المرجع، والواجهة تعكس
 *  الرفض فقط. (أُزيل 01000000007 من القائمة في R64-followup W1:
 *  ثبت أنه لا يوجد حساب حي بذلك الرقم إطلاقًا — انظر REPORT-w1.)
 *  - role === 'admin': حساب مالك المنصة نفسه.
 *  - self: المالك يحاول حذف حسابه هو (نفس id المتصل).
 *  - '01000000004': حساب التوصيل الخاص بأحمد نفسه.
 *  - 'aaa@aaa.com': حساب أحمد بذلك البريد. */
export const PROTECTED_COURIER_PHONE = '01000000004';
export const PROTECTED_EMAIL = 'aaa@aaa.com';
/** رسالة الرفض الموحدة عند محاولة حذف حساب محمي. */
export const PROTECTED_ACCOUNT_MESSAGE = 'الحساب ده محمي وماينفعش يتمسح';

/** F32 RTL: isolate LTR tokens (order/refund/booking codes, phones, emails)
 *  inside Arabic notification sentences with Unicode isolates (U+2066 LRI
 *  … U+2069 PDI) so the bidi algorithm can't reorder them. The code stays
 *  contiguous inside the isolates, so `.includes(code)` checks still pass.
 *  Idempotent: existing isolates are stripped first. */
export function isolateLtrAr(text: string | null | undefined): string {
  if (text == null) return '';
  const s = String(text).replace(/[\u2066\u2069]/g, '');
  const LRI = '\u2066',
    PDI = '\u2069';
  const wrap = (m: string) => LRI + m + PDI;
  return s
    .replace(/(DN|BK|RF|TK|ORD|LEDGER|SUB|SR|RP|VW)-[A-Z0-9-]+/g, wrap)
    .replace(/01[0-9](?: ?[0-9]){8}/g, wrap)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, wrap);
}
export function isProtectedUser(
  target:
    | {
        id?: string;
        role?: string;
        phone?: string | null;
        email?: string | null;
      }
    | null
    | undefined,
  actorId?: string,
): boolean {
  if (!target) return false;
  // حساب مالك المنصة نفسه.
  if (target.role === 'admin') return true;
  // المالك يحاول حذف حسابه هو.
  if (actorId && target.id && target.id === actorId) return true;
  const phone = normalizeEgyptianPhone(target.phone ?? '');
  // حساب التوصيل الخاص بأحمد نفسه.
  if (phone === PROTECTED_COURIER_PHONE) return true;
  // حساب أحمد بذلك البريد.
  if ((target.email ?? '').trim().toLowerCase() === PROTECTED_EMAIL)
    return true;
  return false;
}

/** R64-followup W1 — الهوية المحمية المسماة فقط (الهاتف/البريد،
 *  بلا دور وبلا self): لحارس حذف النشاط. حذف النشاط لا يمس صف
 *  المستخدم المالك أبدًا، لكن نشاطًا يملكه أحمد نفسه (هاتفه
 *  01000000004 أو بريده aaa@aaa.com) هو بيانات أحمد الخاصة —
 *  حذفه يمحو نشاطه. role === 'admin' و self مستثنيان عمدًا هنا:
 *  حارسٌ عليهما كان سيمنع حذف أي نشاط يملكه المالك — ومنها نشاط
 *  الاختبار الذي ينشئه المالك نفسه ويحذفه في R11. */
export function isNamedProtectedIdentity(
  target: { phone?: string | null; email?: string | null } | null | undefined,
): boolean {
  if (!target) return false;
  if (normalizeEgyptianPhone(target.phone ?? '') === PROTECTED_COURIER_PHONE)
    return true;
  if ((target.email ?? '').trim().toLowerCase() === PROTECTED_EMAIL)
    return true;
  return false;
}

/** R61 — Egyptian mobile numbers + full-name script rule, shared by
 *  auth (register / register-email / PATCH /auth/me) and commerce
 *  (createOrder deliveryPhone + the phone fallbacks in the presenters).
 *  ONE definition so the server can never disagree with itself about
 *  what counts as a valid number or name.
 *
 *  Egyptian mobile: 11 digits, 01[0125] + 8 digits (010/011/012/015).
 *  Input is normalised first (spaces/dashes/parens stripped) so a
 *  pasted «0100 000 0001» still validates and is stored canonical. */
/** Escape LIKE/ILIKE wildcards in user search text (%, _, \) so a
 *  search term matches literally instead of acting as a pattern
 *  (enumeration / costly scans). Postgres default escape is backslash. */
export function escapeLikePattern(term: string): string {
  return String(term).replace(/[\\%_]/g, (c) => `\\${c}`);
}
export const EGYPTIAN_MOBILE_RE = /^01[0125]\d{8}$/;
/** Auth-extra P2-10: fold Arabic-Indic (٠-٩) and Eastern Arabic
 *  (۰-۹) digits to ASCII — a number/code typed on an Arabic keyboard
 *  is the same number, and every path (register, login, OTP verify,
 *  resend) must agree on it instead of rejecting legitimate forms. */
export function foldArabicDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (c) => {
    const cp = c.codePointAt(0) ?? 0;
    const base = cp >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(cp - base);
  });
}
export function normalizeEgyptianPhone(phone: unknown): string {
  if (typeof phone !== 'string') return '';
  const digits = foldArabicDigits(phone)
    .replace(/[\s\-()]/g, '')
    .trim();
  // Canonicalise country-code forms to the stored 01… form on EVERY
  // path (previously only login folded +20/20, so register/verify
  // rejected or missed the same number in international form).
  const intl = /^(?:\+20|0020|20)(1[0125]\d{8})$/.exec(digits);
  if (intl) return `0${intl[1]}`;
  return digits;
}
/** Fix round 2 (D10) — the canonical form a phone login must be looked
 *  up by: registration stores normalizeEgyptianPhone() output, and the
 *  sign-in form also folds +20/20 prefixes to the 01… form — an API
 *  caller (or a pasted number) that sends either must match the same
 *  row instead of 401ing with the right password. */
export function canonicalLoginPhone(phone: unknown): string {
  const digits = normalizeEgyptianPhone(phone);
  if (/^\+201[0-9]{9}$/.test(digits)) return '0' + digits.slice(3);
  if (/^201[0-9]{9}$/.test(digits)) return '0' + digits.slice(2);
  return digits;
}
export function isEgyptianMobile(phone: unknown): boolean {
  return EGYPTIAN_MOBILE_RE.test(normalizeEgyptianPhone(phone));
}

/** R61 — the legacy placeholder the frontend used to seed old
 *  addresses that had no phone («01012345678»). It is a LOOKING number,
 *  not a real one: no customer can be reached on it, so every phone
 *  fallback treats it as MISSING — a vendor/courier must see «no
 *  number» rather than a fake number they would call in vain (and a
 *  receipt-confirmation prompt must never point at it). realPhone()
 *  is the single gate: null/empty/placeholder → null, anything else
 *  → the normalised digits. */
export const LEGACY_PLACEHOLDER_PHONE = '01012345678';
export function realPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const n = normalizeEgyptianPhone(phone);
  if (!n || n === LEGACY_PLACEHOLDER_PHONE) return null;
  return n;
}

/** R61 — full-name script rule (register + register-email): every
 *  whitespace-separated part must be letters ONLY — Arabic-script
 *  letters or Latin letters, no digits, no symbols. The Arabic class
 *  is letter-focused on purpose: the raw U+0600–U+06FF range also
 *  contains Arabic-Indic digits (0660–0669, 06F0–06F9), punctuation
 *  (060C ، / 061B ؛ / 061F ؟) and the tatweel (0640), all of which
 *  the «no digits/symbols» clause excludes. Diacritics (064B–0652,
 *  0670) are allowed inside an Arabic part so a vocalised name still
 *  passes. A mixed-script part («G7ب», «أحمد1») fails — the whole
 *  part must be one script's letters. */
const isArabicLetterPart = (p: string): boolean =>
  [...p].every((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return (
      (c >= 0x0621 && c <= 0x064a) ||
      (c >= 0x066e && c <= 0x06d3) ||
      (c >= 0x06fa && c <= 0x06fc) ||
      c === 0x06ff ||
      (c >= 0x064b && c <= 0x0652) ||
      c === 0x0670
    );
  });
const LATIN_LETTER_PART_RE = /^[A-Za-z]+$/;
export function isNameScriptValid(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  return parts.every(
    (p) => isArabicLetterPart(p) || LATIN_LETTER_PART_RE.test(p),
  );
}

export { isUndeliverableEmailDomain } from './email-domain';
