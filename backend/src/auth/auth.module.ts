// Auth module: register/login (phone + password, JWT), activation codes.
// SMS provider is NOT connected yet (see README § "Not yet connected"):
// the phone activation code is returned flagged devOnly:true ONLY in
// explicit local dev/test; in production it is withheld (issuePhoneCode).
// Team L removed the dead login-OTP pair (/auth/otp/*).
import { ExceptCurrentBodyDto, LogoutPendingBodyDto } from '../body-dtos';
import {
  Module,
  Injectable,
  Controller,
  Post,
  Patch,
  Get,
  Delete,
  Param,
  Res,
  Body,
  Query,
  BadRequestException,
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
  UseGuards,
  ValidationPipe,
  HttpException,
  HttpStatus,
  Optional,
  Req,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import {
  isDbUnavailable,
  isPoolCheckoutTimeout,
} from '../http-exception-filter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull, Not, LessThan, MoreThan } from 'typeorm';
import { JwtModule, JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import {
  IsString,
  IsOptional,
  MinLength,
  IsEmail,
  IsBoolean,
  IsIn,
  MaxLength,
} from 'class-validator';
import { isValidGender, normalizeGender } from '../vendor-titles';
import { accountStatusLoginMessageAr } from '../account-suspension';
import {
  effectiveAccountStatus,
  isGrantExpired,
  userToggleAllowed,
} from '../grant-duration';
import { prepareNotification } from '../notification-copy';
import {
  User,
  OtpCode,
  Employee,
  Vendor,
  Courier,
  Notification,
  AuditLog,
  RoleEntity,
  VendorTeamMember,
  AuthSession,
  AuthRefreshToken,
  LogoutNonce,
  AppConfig,
  PhoneClaim,
  userSelectWithPasswordHash,
} from '../entities';
import { assertOwnerOptionEnabled } from '../owner-options';
import { PushModule, PushService, RealtimeService } from '../push/push.module';
import { JwtAuthGuard, CurrentUser } from '../common';
import { isDemoPhone } from '../reset-spare';
import type { AuthedUser } from '../common';
/** R61 — Egyptian mobile + name-script validation, shared with
 *  commerce (see common.ts). */
import {
  isEgyptianMobile,
  normalizeEgyptianPhone,
  canonicalLoginPhone,
  isNameScriptValid,
  realPhone,
  foldArabicDigits,
} from '../common';
import { isUndeliverableEmailDomain } from '../email-domain';
import {
  effectivePermissions,
  isBaseRoleName,
  isPlatformOwnerRow,
  teamRowEffectiveActive,
  effectiveTeamPermissions,
  visibleTeamWindows,
  teamMembershipActive,
  effectiveTeamPermissionsWithToggles,
  effectiveResourceScopes,
} from '../rbac';
import { buildLoginAuditRow } from '../audit-format';
import {
  AuditUnavailableError,
  auditBuildSha,
  auditEnvironment,
  redactAuditDetails,
} from '../audit-sensitive';
import type { LoginAuditMethod } from '../audit-format';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import { MailerService } from '../mail/mailer.service';
import { MailModule } from '../mail/mail.module';
import {
  assertPasswordStrength,
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_LENGTH,
} from '../input-limits';
import { sharedLimiter, DbSharedLimiter } from '../scale/shared-limiter';
import { resolveScaleConfig } from '../scale/scale-config';
import {
  isProductionLike,
  isLocalDevEnv,
  testAffordancesAllowed,
  isLowEntropySecret,
} from '../prod-env';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_REUSE_LEEWAY_MS,
  REFRESH_GRACE_MAX_REDEMPTIONS,
  mintRefreshToken,
  sessionExpiry,
  sessionPolicyExpired,
  absoluteSessionCapMs,
  refreshIdleMs,
  SESSION_NO_EXPIRY_AT,
  hashRefreshToken,
  parseRefreshToken,
  deviceFingerprint,
  ipHash,
  deviceLabel,
  isMobileClient,
  refreshCookieHeaders,
  clearRefreshCookie,
  readRefreshCookie,
  stepUpSatisfied,
} from './session-policy';
import type { RequestContext } from './session-policy';
import { allowedCorsOrigins } from '../cors';
import { makeLogoutNonce, hashLogoutNonce } from './logout-nonce';
import type { LimiterQuery } from '../scale/shared-limiter';

/** Minimal typed shapes for the Express req/res this controller
 *  actually touches (headers/ip + Set-Cookie) — replaces `any` so
 *  header access is checked instead of unsafe. */
interface AuthReq {
  headers?: Record<string, string | undefined>;
  ip?: string;
}
interface AuthRes {
  setHeader?: (name: string, value: string | string[]) => void;
}

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (401 /
 *  404), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Adv5 P2-1: a legacy customRoleId may hold the role NAME, not a UUID.
 *  Looking it up by id then reaches Postgres as a uuid cast and 500s
 *  every login/refresh of that user. Resolve by id only for a real
 *  UUID, otherwise by name (same rule as admin resolveRole). */
export function customRoleWhere(customRoleId: string) {
  return UUID_RE.test(customRoleId)
    ? { id: customRoleId }
    : { name: customRoleId };
}

/** Proven pre-migration DB shape ONLY (Hassan batch 1): the
 *  logout_nonces table / logoutNonceHash column does not exist yet
 *  (SQLSTATE 42P01 undefined_table, 42703 undefined_column — read
 *  from the error or its TypeORM driverError). This is the sole
 *  condition under which logoutPending may fall back to the legacy
 *  single-slot path, which bumps tokenVersion (all devices). Any
 *  other lookup failure (connection, timeout, permission, …) must
 *  fail closed: falling through on a transient error would turn a
 *  per-device offline logout into an all-device revocation. */
export function isPreMigrationLogoutError(e: unknown): boolean {
  const codeOf = (v: unknown): string | undefined => {
    if (!v || typeof v !== 'object') return undefined;
    const code = (v as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  };
  const code =
    codeOf(e) ?? codeOf((e as { driverError?: unknown } | null)?.driverError);
  return code === '42P01' || code === '42703';
}

/** Continuous sessions (2026-12-13) — access JWT is 10 minutes,
 *  auto-renewed by the rotating refresh token, so the user is never
 *  asked for a password periodically while a leaked access token is
 *  worth at most 10 minutes (and dies instantly on session revoke).
 *  JWT_EXPIRES_IN_SECONDS may only SHORTEN it; 0 / no-expiry and
 *  values above the cap are refused (the old 30-day/no-exp opt-in is
 *  retired — legacy tokens without sid are rejected by the guard). */
export function jwtExpiresInSeconds(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.JWT_EXPIRES_IN_SECONDS?.trim();
  if (!raw) return ACCESS_TOKEN_TTL_SECONDS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > ACCESS_TOKEN_TTL_SECONDS) {
    throw new Error(
      `JWT_EXPIRES_IN_SECONDS must be an integer in 1..${ACCESS_TOKEN_TTL_SECONDS} (access tokens are short-lived; refresh renews them)`,
    );
  }
  return n;
}

/** Session binding resolved from the DB (D2 fix, 2026-11-28): a login used
 *  to return ONLY users.role ('customer' for every employee, vendor and
 *  courier), so the frontend could never tell an employee from a plain
 *  customer and showed every owner tab to staff. The session now joins
 *  the linked records — employee, owned vendor(s), courier — so the
 *  frontend can hide every owner-only tab/section from employees and
 *  scope merchants to their own business. */
/** Auth-extra P2-8: OTP codes are 6 digits (900k space) — a bcrypt
 *  hash of one is cracked offline in seconds from any DB leak/backup
 *  while the code is live. Store instead an HMAC keyed by a server
 *  secret (domain-separated from JWT signing, bound to purpose +
 *  identifier so a hash cannot be transplanted to another account):
 *  without the secret the stored value cannot be brute-forced at
 *  all. Legacy bcrypt hashes (codes issued before this deploy, 10-min
 *  life) still verify via bcrypt so no in-flight code breaks. */
let otpHmacFallbackSecret: string | null = null;
function otpHmacKey(): string {
  const env = process.env.JWT_SECRET?.trim();
  if (env) return env;
  // Local dev without JWT_SECRET: per-boot random, like the JWT
  // fallback — codes simply do not survive a restart.
  otpHmacFallbackSecret ??= crypto.randomBytes(32).toString('hex');
  return otpHmacFallbackSecret;
}
export function hashOtpCode(
  code: string,
  purpose: string,
  identifier: string,
): string {
  const mac = crypto
    .createHmac('sha256', otpHmacKey())
    .update(
      `dn-otp-v1:${purpose}:${identifier}:${foldArabicDigits(code.trim())}`,
    )
    .digest('hex');
  return `hmac:v1:${mac}`;
}
export async function otpCodeMatches(
  code: string,
  storedHash: string,
  purpose: string,
  identifier: string,
): Promise<boolean> {
  const presented = foldArabicDigits(String(code ?? '').trim());
  if (storedHash.startsWith('hmac:v1:')) {
    const expected = Buffer.from(hashOtpCode(presented, purpose, identifier));
    const actual = Buffer.from(storedHash);
    return (
      expected.length === actual.length &&
      crypto.timingSafeEqual(expected, actual)
    );
  }
  // Legacy pre-deploy code (bcrypt): verify as before.
  return bcrypt.compare(presented, storedHash);
}

export interface SessionBinding {
  employee: {
    id: string;
    jobTitle: string;
    departmentId: string | null;
    accountStatus: string;
    hireDate: string | null;
  } | null;
  vendorId: string | null;
  vendorIds: string[];
  /** فكرة 1 (موظفين التاجر): الأنشطة اللي الحساب موظف نشط فيها
   *  وصلاحياته في كل نشاط — مدخل الموظف للوحة النشاط من حسابه،
   *  والواجهة تخفي ما لا صلاحية له. فاضية لغير الموظفين. */
  teamMemberships: Array<{
    id: string;
    vendorId: string;
    vendorName: string | null;
    role: string;
    permissions: string[];
    expiresAt: Date | null;
    effectivePermissions: string[];
    effectiveStatus: 'active' | 'inactive';
    permissionWindows: unknown[];
    resourceScopes: Record<string, string[]>;
    emergencyDelegation: Record<string, unknown> | null;
  }>;
  /** Phase1A.2 (merchant scope): the ONE vendor this account serves
   *  as a scoped merchant employee (custom role + scopeVendorId),
   *  validated exactly like effectivePermissions (active account,
   *  non-base custom role, employee record not suspended/terminated,
   *  vendor exists). Login/me/permissions all carry it — before this
   *  only /auth/permissions did, so a restored session rendered the
   *  vendor panel with no activity («لا يوجد نشاط») despite the scope. */
  scopeVendorId: string | null;
  scopeVendorName: string | null;
  courier: {
    id: string;
    status: string;
    availability: string;
    lat: number | null;
    lng: number | null;
    lastLocationAt: Date | null;
    vehicleType: string | null;
    coverageAreas: string[];
    coverageAreasEn: string[] | null;
    company: string | null;
    affiliationLabel: string;
  } | null;
}

/** R35 (D-69): four-part name — ≥4 non-empty whitespace-separated
 *  parts. Mirrors the browser rule (frontend isFourPartName, enforced
 *  in sendRegCode). The server is the authority: a name with fewer
 *  parts is rejected here, never only in the browser. */
function isFourPartName(name: string): boolean {
  return (
    typeof name === 'string' &&
    name.trim().split(/\s+/).filter(Boolean).length >= 4
  );
}

/** R35 (S7-D1): the phone path offers NO role choice — every new
 *  account is a customer; vendor/courier grants go through Ahmed
 *  alone (owner panel). A `role` key in the body is dropped by the
 *  whitelist ValidationPipe, and register() forces 'customer'. */
export class RegisterDto {
  @IsString() @MaxLength(32) phone!: string;
  @IsString()
  @MinLength(MIN_PASSWORD_LENGTH)
  @MaxLength(MAX_PASSWORD_BYTES)
  password!: string;
  @IsString() @MaxLength(255) fullName!: string;
  @IsOptional() @IsString() @MaxLength(255) city?: string;
  /** Optional gender at signup (male/female) — recorded as-is, NULL
   *  when omitted. Never inferred; an invalid value is rejected. */
  @IsOptional() @IsIn(['male', 'female']) gender?: 'male' | 'female';
}
export class LoginDto {
  @IsString() @MaxLength(32) phone!: string;
  // Login-field cap (bcrypt CPU): generous 256 so a legacy password
  // set before the 72-byte set-cap still signs in.
  @IsString() @MaxLength(256) password!: string;
}
/** Email signup (the app's form: name + email + password, no role choice).
 *  The account is created UNVERIFIED; a 6-digit activation code is issued
 *  (POST /auth/verify-email) and NO token is returned until it is verified.
 *  R61 — `phone` is REQUIRED here too (the app's signup form uses this
 *  path, so email-only accounts with phone NULL can no longer be created):
 *  an Egyptian mobile, unique across accounts. The frontend collects it
 *  at signup; legacy email-only accounts add it via PATCH /auth/me. */
export class RegisterEmailDto {
  @IsString() @MaxLength(255) fullName!: string;
  @IsEmail() @MaxLength(254) email!: string;
  @IsString()
  @MinLength(MIN_PASSWORD_LENGTH)
  @MaxLength(MAX_PASSWORD_BYTES)
  password!: string;
  @IsString() @MaxLength(32) phone!: string;
  /** Optional gender at signup — see RegisterDto. */
  @IsOptional() @IsIn(['male', 'female']) gender?: 'male' | 'female';
}
export class VerifyEmailDto {
  @IsEmail() @MaxLength(254) email!: string;
  @IsString() @MaxLength(32) code!: string;
  /** Team L (pre-hijack): the password set at (re-)registration.
   *  Required whenever the code carries a pending credential (a
   *  re-registration of an unverified account); when supplied it must
   *  match the credential being activated, so a code holder can never
   *  activate a password somebody else planted. */
  @IsOptional() @IsString() @MaxLength(MAX_PASSWORD_BYTES) password?: string;
}
export class VerifyPhoneDto {
  @IsString() @MaxLength(32) phone!: string;
  @IsString() @MaxLength(32) code!: string;
  @IsOptional() @IsString() @MaxLength(MAX_PASSWORD_BYTES) password?: string;
}
export class ResendCodeDto {
  @IsEmail() @MaxLength(254) email!: string;
}
/** CUS-014 forgot/reset password (2026-12-16): email code, same OTP
 *  infrastructure as activation (purpose 'password_reset'). */
export class ForgotPasswordDto {
  @IsEmail() @MaxLength(254) email!: string;
}
export class ResetPasswordDto {
  @IsEmail() @MaxLength(254) email!: string;
  @IsString() @MaxLength(32) code!: string;
  @IsString()
  @MinLength(MIN_PASSWORD_LENGTH)
  @MaxLength(MAX_PASSWORD_BYTES)
  newPassword!: string;
}
/** Email login. The identifier may also be the username `admin`, which is
 *  an alias for the owner account (email ahmed99220022@gmail.com, role
 *  admin) — so it is validated as a plain string, not as an email address. */
export class LoginEmailDto {
  @IsString() @MaxLength(254) email!: string;
  @IsString() @MaxLength(256) password!: string;
}
export class ChangePasswordDto {
  @IsString() @MaxLength(256) currentPassword!: string;
  @IsString()
  @MinLength(MIN_PASSWORD_LENGTH)
  @MaxLength(MAX_PASSWORD_BYTES)
  newPassword!: string;
}
/** R35 (F-LocalOnly, D-71): the «بيانات حسابك» save (saveRegProfile)
 *  edited the local customer mirror only. The display name now has a
 *  server write-through. Email is deliberately NOT editable here: it
 *  is the login identity and the activation-code destination — changing
 *  it without re-verification could lock the account out of email codes.
 *  The frontend shows the email read-only. */
export class UpdateMeDto {
  /** R61 — fullName is optional now: a legacy email-only account adds
   *  its mobile via PATCH /auth/me with `{ phone }` alone, without
   *  having to resend its name. When fullName IS sent it is still
   *  trimmed and saved, exactly as before (no new name rule here —
   *  the 4-part/script checks live on the register paths only, so a
   *  legacy account is never blocked from adding its phone by its
   *  existing name). */
  @IsOptional() @IsString() @MinLength(2) @MaxLength(255) fullName?: string;
  /** R61 — optional mobile for legacy email-only accounts (and for
   *  any account correcting its number). Same Egyptian-mobile format
   *  + uniqueness rule as registration; validated in updateMe().
   *  F32 (profile-change rule — Ahmed 2026-12-07 18:14): CHANGING an
   *  existing account phone needs MANAGEMENT approval (WhatsApp
   *  01091463109) — updateMe() rejects it; only ADDING a phone to an
   *  account that has none (R61/R44 legacy email-only) is allowed
   *  here. Email is not in this DTO at all (not editable). */
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  /** The user sets/clears their own recorded gender ('male' |
   *  'female'; null clears it back to unknown). Invalid values are
   *  rejected — gender is never inferred. */
  @IsOptional() @IsIn(['male', 'female']) gender?: 'male' | 'female' | null;
  /** P1-6: لغة الواجهة على الخادم لاحترامها في push/البريد. */
  @IsOptional() @IsIn(['ar', 'en']) preferredLang?: 'ar' | 'en' | null;
}
/** Auth-extra P1-1: holder objects to a phone claim against his
 *  number (claimId optional — defaults to his pending claim). */
export class PhoneClaimObjectDto {
  @IsOptional() @IsString() @MaxLength(64) claimId?: string;
}
/** Owner impersonates an employee (fix round 3, F3 — «تصرّف كموظف»). */
export class ImpersonateDto {
  @IsString() @MaxLength(128) employeeId!: string;
}
export class RefreshDto {
  /** Mobile only: the refresh token from platform secure storage.
   *  Web sends it as the HttpOnly cookie and no body field. */
  @IsOptional() @IsString() @MaxLength(512) refreshToken?: string;
}
export class StepUpDto {
  @IsString() @MaxLength(256) password!: string;
}
export class LogoutDto {
  /** true = sign out everywhere (central revoke); default = this device. */
  @IsOptional() @IsBoolean() all?: boolean;
}
export class LogoutDeviceDto {
  /** Mobile only: refresh token from platform secure storage.
   *  Web sends it as the HttpOnly cookie and no body field. */
  @IsOptional() @IsString() @MaxLength(512) refreshToken?: string;
  /** The session the client meant to log out (its persisted
   *  pending-logout flag). If the presented cookie/token now belongs
   *  to a DIFFERENT (newer, explicit) sign-in, that session must not
   *  be revoked by the stale pending logout — superseded instead. */
  @IsOptional() @IsString() @MaxLength(64) sessionId?: string;
}

@Injectable()
export class AuthService {
  // Hash ثابت لمقارنة توقيت وهمية عند غياب الحساب (منع تعداد بالتوقيت).
  private static readonly DUMMY_HASH = bcrypt.hashSync(
    'dn-dummy-timing-guard',
    10,
  );
  /** Adv5-sec P2-5: passwordHash is select:false — credential
   *  checks load it explicitly (every column named, derived
   *  from metadata). All other loads never carry the hash. */
  private findUserWithHash(where: {
    id?: string;
    phone?: string;
    email?: string;
  }): Promise<User | null> {
    const select = userSelectWithPasswordHash(
      (this.users as unknown as { metadata?: never }).metadata,
    );
    return this.users.findOne({
      where,
      ...(select ? { select } : {}),
    });
  }
  constructor(
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(OtpCode) private otps: Repository<OtpCode>,
    @InjectRepository(Employee) private employees: Repository<Employee>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(RoleEntity) private roles: Repository<RoleEntity>,
    private jwt: JwtService,
    private mailer: MailerService,
    // فكرة 1: في الآخر عشان mocks الاختبارات الموضعية ما تتكسرش.
    @Optional()
    @InjectRepository(VendorTeamMember)
    private teamMembers?: Repository<VendorTeamMember>,
    // Continuous sessions — optional ONLY so positional unit-test
    // construction keeps working; AuthModule always provides them.
    @Optional()
    @InjectRepository(AuthSession)
    private sessions?: Repository<AuthSession>,
    @Optional()
    @InjectRepository(AuthRefreshToken)
    private refreshTokens?: Repository<AuthRefreshToken>,
    @Optional()
    @InjectRepository(Notification)
    private notifications?: Repository<Notification>,
    // Revoke-closes-open-stream: last + optional, same reason.
    @Optional() private realtime?: RealtimeService,
    // OFF-02 registry absorbed into sid (final merge): last +
    // optional for the same mock reason. Absent (old unit mocks) =
    // pre-registry behaviour: mint writes only the legacy slot.
    @Optional()
    @InjectRepository(LogoutNonce)
    private logoutNonces?: Repository<LogoutNonce>,
    // Owner options: last + optional for positional unit mocks.
    @Optional()
    @InjectRepository(AppConfig)
    private appConfig?: Repository<AppConfig>,
    // Timed-toggle truth for team effective permissions; optional
    // for positional unit mocks (absent = row/window grants only).
    @Optional() @InjectDataSource() private ds?: DataSource,
    // Notify-extra P2-3: security alerts also push. Last + optional
    // for positional unit mocks.
    @Optional() private push?: PushService,
    // Auth-extra P1-1 phone claims: last + optional for positional
    // unit mocks. Absent = claims cannot open, so an email-verified
    // holder is simply never detached (fail-safe direction).
    @Optional()
    @InjectRepository(PhoneClaim)
    private phoneClaims?: Repository<PhoneClaim>,
  ) {}

  /** Best-effort immediate SSE close after a DB invalidation
   *  (logout / password change). Never fails the auth action;
   *  the periodic revalidation in RealtimeService is the backstop. */
  private closeRealtime(userId: string, reason: string): void {
    try {
      this.realtime?.closeUser(userId, reason);
    } catch {
      /* */
    }
  }

  /** Per-device variant: close only that session's SSE streams;
   *  the user's other devices stay connected. */
  private closeRealtimeSession(
    userId: string,
    sid: string,
    reason: string,
  ): void {
    try {
      this.realtime?.closeSession(userId, sid, reason);
    } catch {
      /* */
    }
  }

  /** Authentication audit (2026-12-20): logout / own-session revoke /
   *  refresh-token reuse / password change were invisible in the
   *  hash-chained audit log (only login was recorded). One row per
   *  real state transition — callers gate on the conditional-update
   *  `affected` count so repeats/replays never duplicate a row.
   *  Details are deep-redacted and carry only scope/session id/
   *  generation/outcome: never a password, token, nonce or hash.
   *  `mandatory` (password change) is fail-closed: the caller writes
   *  the 'started' row BEFORE mutating credentials and aborts if the
   *  audit write is unavailable. Protective revocations (logout,
   *  revoke, reuse) always execute — access dies even if the audit
   *  store is down (that is the fail-closed direction for access) —
   *  and a failed audit write is logged server-side, never silently
   *  swallowed and never resurrects the session. */
  private async recordAuthAudit(
    action: string,
    userId: string,
    details: Record<string, unknown>,
    opts: {
      mandatory?: boolean;
      actorName?: string | null;
      actorRole?: string | null;
    } = {},
  ): Promise<void> {
    try {
      // No extra user lookup here: callers that already hold the
      // user pass the name/role snapshot; otherwise actorId alone
      // is stored and listAudit resolves name/role at read time
      // (same as legacy rows). Keeps logoutPending's atomic-claim
      // path free of any verify-style read.
      const actorName = opts.actorName ?? null;
      const actorRole = opts.actorRole ?? null;
      await this.audit.save(
        this.audit.create({
          actorId: userId,
          actorName: actorName?.slice(0, 200) ?? null,
          actorRole,
          action,
          resourceType: 'user',
          resourceId: userId,
          resourceName: actorName?.slice(0, 200) ?? null,
          details: redactAuditDetails(details) as Record<string, unknown>,
          environment: auditEnvironment(),
          buildSha: auditBuildSha(),
        }),
      );
    } catch (e) {
      if (opts.mandatory) {
        throw new AuditUnavailableError(redactLogString((e as Error).message));
      }
      console.error(
        '[audit-auth] failed:',
        action,
        redactLogString((e as Error).message),
      );
    }
  }

  /** Resolve the session binding for a user: employee record, owned
   *  vendors, courier record. A user with no linked records gets nulls
   *  (plain customer).
   *  R36 decision 10 (owner-first): the owner identity ALWAYS wins —
   *  an owner who also has an employees row (the suite creates one for
   *  the owner user at test-e2e.py B6, and Ahmed may assign one in real
   *  life) is still the owner, never an employee. Returning `employee`
   *  here used to make the frontend treat the owner as an impersonating
   *  employee and filter his bell against the employee id, emptying it
   *  (50 → 0). The employees row is therefore ignored for role
   *  'admin'; the owner's vendor/courier links (if any) still resolve.
   *  Unified login: ONLY an 'active' employee record binds. A
   *  suspended/terminated record binds nothing — the person keeps
   *  signing in as whatever else they are (vendor/customer, roles are
   *  NOT exclusive) and lands as a plain customer when there is no
   *  other link; the employee session, the JWT employeeId claim and
   *  the frontend's employee UI all derive from this one place, so
   *  they can never disagree. */
  /** Audit-arch2: otp_codes only ever grew — every register/login/
   *  resend inserts a row and nothing deleted expired ones, so the
   *  verify lookups scan an ever-bigger index at platform scale.
   *  Codes live minutes; the resend/recency gates look back at
   *  most an hour. Delete rows expired >7 days ago (generous
   *  forensic window; codeHash only, no plaintext ever stored).
   *  Rides the existing scheduler as a 6h interval task (main.ts). */
  async pruneExpiredOtps(now = new Date()): Promise<{ deleted: number }> {
    const cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    // C2: bounded batches (1000 x 20) like session prune.
    const mgr = (this.otps as unknown as { manager?: { query?: unknown } })
      .manager;
    if (mgr && typeof mgr.query === 'function') {
      const q = mgr.query.bind(mgr) as (
        sql: string,
        p: unknown[],
      ) => Promise<unknown>;
      let deleted = 0;
      for (let i = 0; i < 20; i++) {
        const rows = (await q(
          `DELETE FROM otp_codes WHERE id IN (SELECT id FROM otp_codes WHERE "expiresAt" < $1 LIMIT 1000) RETURNING id`,
          [cutoff],
        )) as unknown[];
        const n = Array.isArray(rows) ? rows.length : 0;
        deleted += n;
        if (n < 1000) break;
      }
      return { deleted };
    }
    const r = await this.otps.delete({ expiresAt: LessThan(cutoff) });
    return { deleted: r.affected ?? 0 };
  }

  /** Prune dead session rows (Phase2 track B retention): sessions
   *  expired >7d OR revoked >7d, and refresh generations expired
   *  >7d (rotation extends a used row's expiry to the session's, so
   *  reuse detection lives exactly as long as the session + 7d
   *  forensic grace). Idle-fix (2026-12-14): with idle+cap unset
   *  (the default, every role) a session NEVER expires by
   *  inactivity, so expiry-based pruning must not delete it — a
   *  legacy row stored under the retired 30d/180d windows would
   *  otherwise be pruned a week after its stored expiry and the
   *  returning user logged out by the janitor. Expiry pruning
   *  therefore applies only to a role bucket that actually has an
   *  opt-in idle window or absolute cap configured; revoked-row
   *  pruning is unchanged. Bulk criteria deletes on the
   *  expiresAt/revokedAt indexes — never load-all + N deletes.
   *  On a real DB the deletes run in bounded 1000-row batches so a
   *  backlog cannot take one giant lock; every instance may run this
   *  (exclusive:false) — deletes are idempotent. Rides the 6h
   *  scheduler next to pruneExpiredOtps. */
  async pruneExpiredSessions(now = new Date()): Promise<{ deleted: number }> {
    if (!this.sessions || !this.refreshTokens) return { deleted: 0 };
    const cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const expiryPrunable = (role: string | null | undefined) =>
      absoluteSessionCapMs(role) > 0 || refreshIdleMs(role) > 0;
    const adminPrunable = expiryPrunable('admin');
    const customerPrunable = expiryPrunable('customer');
    let deleted = 0;
    try {
      const mgr = (
        this.sessions as unknown as { manager?: { query?: unknown } }
      ).manager;
      if (mgr && typeof mgr.query === 'function') {
        const q = mgr.query.bind(mgr) as (
          sql: string,
          p: unknown[],
        ) => Promise<unknown>;
        const batch = async (sql: string, params: unknown[] = [cutoff]) => {
          for (let i = 0; i < 20; i++) {
            const rows = (await q(sql, params)) as unknown[];
            const n = Array.isArray(rows) ? rows.length : 0;
            deleted += n;
            if (n < 1000) break;
          }
        };
        if (adminPrunable || customerPrunable) {
          await batch(
            `DELETE FROM auth_refresh_tokens WHERE id IN
            (SELECT t.id FROM auth_refresh_tokens t
               LEFT JOIN users u ON u.id = t."userId"
              WHERE t."expiresAt" < $1
                AND ((u.role = 'admin' AND $2) OR (COALESCE(u.role, '') <> 'admin' AND $3))
              LIMIT 1000) RETURNING id`,
            [cutoff, adminPrunable, customerPrunable],
          );
        }
        await batch(`DELETE FROM auth_refresh_tokens WHERE id IN
          (SELECT t.id FROM auth_refresh_tokens t JOIN auth_sessions s ON s.id = t."sessionId"
            WHERE s."revokedAt" < $1 LIMIT 1000) RETURNING id`);
        await batch(
          `DELETE FROM auth_sessions WHERE id IN
          (SELECT s.id FROM auth_sessions s
             LEFT JOIN users u ON u.id = s."userId"
            WHERE s."revokedAt" < $1
               OR (s."expiresAt" < $1
                   AND ((u.role = 'admin' AND $2) OR (COALESCE(u.role, '') <> 'admin' AND $3)))
            LIMIT 1000) RETURNING id`,
          [cutoff, adminPrunable, customerPrunable],
        );
        // Auth-extra P2-3: bounded growth for the auth side tables.
        // Each is best-effort (pre-migration table = skip, never abort
        // the session prune above).
        const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const bestEffort = async (sql: string, params: unknown[]) => {
          try {
            await batch(sql, params);
          } catch {
            /* pre-migration shape: nothing to prune yet */
          }
        };
        // Refresh generations: a used row is reuse evidence, but not
        // forever — 7 days after use (the forensic grace) it goes,
        // even while its session lives on (sentinel expiry). A token
        // presented after that is simply unknown (401, no revoke).
        await bestEffort(
          `DELETE FROM auth_refresh_tokens WHERE id IN
            (SELECT id FROM auth_refresh_tokens
              WHERE "usedAt" < $1 LIMIT 1000) RETURNING id`,
          [cutoff],
        );
        // Logout nonces: revoked >7d go; unrevoked >24h go EXCEPT the
        // latest per session (the one an offline logout would present;
        // access tokens live 10 minutes so older rows guard nothing).
        await bestEffort(
          `DELETE FROM logout_nonces WHERE id IN
            (SELECT id FROM logout_nonces WHERE "revokedAt" < $1
              LIMIT 1000) RETURNING id`,
          [cutoff],
        );
        await bestEffort(
          `DELETE FROM logout_nonces WHERE id IN
            (SELECT n.id FROM logout_nonces n
              WHERE n."revokedAt" IS NULL AND n."createdAt" < $1
                AND EXISTS (SELECT 1 FROM logout_nonces n2
                  WHERE COALESCE(n2."sessionId"::text, n2."userId"::text)
                      = COALESCE(n."sessionId"::text, n."userId"::text)
                    AND (n2."createdAt" > n."createdAt"
                      OR (n2."createdAt" = n."createdAt" AND n2.id > n.id)))
              LIMIT 1000) RETURNING id`,
          [dayAgo],
        );
        // Lockout counters: expired windows are dead weight with
        // attacker-chosen keys — delete once a day past expiry.
        await bestEffort(
          `DELETE FROM auth_lockout_counters WHERE "keyHash" IN
            (SELECT "keyHash" FROM auth_lockout_counters
              WHERE "windowStart"
                      + make_interval(secs => "windowMs" / 1000.0) < $1
              LIMIT 1000) RETURNING "keyHash" AS id`,
          [dayAgo],
        );
      } else {
        const roleOf = async (userId: string) =>
          (
            await this.users
              .findOne({ where: { id: userId } })
              .catch(() => null)
          )?.role ?? null;
        const expiredSessions = await this.sessions.find({
          where: { expiresAt: LessThan(cutoff) },
        });
        const doomed: AuthSession[] = [];
        for (const s of expiredSessions) {
          if (expiryPrunable(await roleOf(s.userId))) doomed.push(s);
        }
        if (adminPrunable || customerPrunable) {
          const staleTokens = await this.refreshTokens.find({
            where: { expiresAt: LessThan(cutoff) },
          });
          for (const t of staleTokens) {
            if (expiryPrunable(await roleOf(t.userId))) {
              const d = await this.refreshTokens.delete({ id: t.id });
              deleted += d.affected ?? 0;
            }
          }
        }
        // Session-proof fix: the fallback used to delete doomed
        // sessions but leave their refresh rows orphaned — the
        // real-DB path above deletes them via the revokedAt join.
        // Mirror it here.
        doomed.push(
          ...(await this.sessions.find({
            where: { revokedAt: LessThan(cutoff) },
          })),
        );
        const seen = new Set<string>();
        for (const s of doomed) {
          if (seen.has(s.id)) continue;
          seen.add(s.id);
          const orphan = await this.refreshTokens.delete({ sessionId: s.id });
          deleted += orphan.affected ?? 0;
          const e = await this.sessions.delete({ id: s.id });
          deleted += e.affected ?? 0;
        }
        // Auth-extra P2-3 (fallback mirror): used refresh generations
        // >7d and stale logout nonces (latest per session kept).
        const usedOld = await this.refreshTokens
          .find({ where: { usedAt: LessThan(cutoff) } })
          .catch(() => [] as AuthRefreshToken[]);
        for (const t of usedOld) {
          if (!t.usedAt) continue;
          const d = await this.refreshTokens.delete({ id: t.id });
          deleted += d.affected ?? 0;
        }
        if (this.logoutNonces) {
          const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          const nonces = await this.logoutNonces
            .find({ where: {} })
            .catch(() => [] as LogoutNonce[]);
          const latest = new Map<string, LogoutNonce>();
          for (const n of nonces) {
            const k = n.sessionId ?? n.userId;
            const cur = latest.get(k);
            if (
              !cur ||
              new Date(n.createdAt).getTime() >
                new Date(cur.createdAt).getTime()
            )
              latest.set(k, n);
          }
          for (const n of nonces) {
            const revokedOld = n.revokedAt && new Date(n.revokedAt) < cutoff;
            const staleUnrevoked =
              !n.revokedAt &&
              new Date(n.createdAt) < dayAgo &&
              latest.get(n.sessionId ?? n.userId)?.id !== n.id;
            if (revokedOld || staleUnrevoked) {
              const d = await this.logoutNonces.delete({ id: n.id });
              deleted += d.affected ?? 0;
            }
          }
        }
      }
    } catch (e) {
      console.error(
        '[auth] session prune failed:',
        redactLogString((e as Error).message),
      );
    }
    return { deleted };
  }

  async sessionBinding(
    userId: string,
    // PHASE3-PERF: me()/token()/authPayload()/refresh already loaded
    // the user row — reloading it here (full row, passwordHash
    // included) was a duplicate round trip on every login/me/refresh.
    preloadedUser?: User | null,
  ): Promise<SessionBinding> {
    const [user, emp, mine, cour, teamRowsAll] = await Promise.all([
      preloadedUser !== undefined
        ? Promise.resolve(preloadedUser)
        : this.users.findOne({
            where: { id: userId },
            select: {
              id: true,
              role: true,
              status: true,
              statusExpiresAt: true,
              scopeVendorId: true,
              customRoleId: true,
              customRoleExpiresAt: true,
            },
          }),
      this.employees.findOne({
        where: { userId },
        select: {
          id: true,
          jobTitle: true,
          departmentId: true,
          accountStatus: true,
          hireDate: true,
        },
      }),
      this.vendors.find({
        where: { ownerId: userId },
        select: { id: true, status: true },
      }),
      this.couriers.findOne({
        where: { userId },
        select: {
          id: true,
          status: true,
          availability: true,
          lat: true,
          lng: true,
          lastLocationAt: true,
          vehicleType: true,
          coverageAreas: true,
          company: true,
        },
      }),
      this.teamMembers
        ?.find({
          where: { userId },
          order: { createdAt: 'ASC' },
          select: {
            id: true,
            vendorId: true,
            role: true,
            permissions: true,
            status: true,
            permissionWindows: true,
            expiresAt: true,
          },
        })
        .then((rows) => rows.filter((r) => teamMembershipActive(r))) ??
        Promise.resolve([]),
    ]);
    // خيارات بمدة: العضوية المعروضة = الفعّالة دلوقتي بس (منع
    // مؤقت/حالة غير نشطة بلا سماح = مش عضوية شغّالة)، وصلاحياتها
    // الفعّالة بعد النوافذ — permissions تفضل الفعّالة زي ما
    // الواجهة بتقراها، والأساسية في effectivePermissions مكررة
    // للإيضاح مع النوافذ والحالة الفعّالة.
    const teamRows = teamRowsAll.filter((r) => teamMembershipActive(r));
    const teamVendorIds = [...new Set(teamRows.map((r) => r.vendorId))];
    const teamVendors = teamVendorIds.length
      ? await this.vendors.find({
          where: teamVendorIds.map((id) => ({ id })),
          select: { id: true, nameAr: true },
        })
      : [];
    const teamVendorName = new Map(teamVendors.map((v) => [v.id, v.nameAr]));
    const isOwner = user?.role === 'admin';
    // Phase1A.2: resolve the scoped-merchant-employee activity.
    let scopeVendorId: string | null = null;
    let scopeVendorName: string | null = null;
    if (
      !isOwner &&
      effectiveAccountStatus(user?.status, user?.statusExpiresAt) ===
        'active' &&
      user?.scopeVendorId &&
      user.customRoleId &&
      !isGrantExpired(user.customRoleExpiresAt) &&
      !(emp && emp.accountStatus !== 'active')
    ) {
      const roleRow = await this.roles.findOne({
        where: customRoleWhere(user.customRoleId),
      });
      if (roleRow && !isBaseRoleName(roleRow.name)) {
        const scopeVendor = await this.vendors.findOne({
          where: { id: user.scopeVendorId },
        });
        if (scopeVendor) {
          scopeVendorId = scopeVendor.id;
          scopeVendorName = scopeVendor.nameAr ?? null;
        }
      }
    }
    const teamEffective = new Map<string, string[]>();
    for (const r of teamRows) {
      teamEffective.set(
        r.id,
        this.ds
          ? await effectiveTeamPermissionsWithToggles(this.ds, r)
          : effectiveTeamPermissions(r),
      );
    }
    const approved = mine.filter((v) => v.status === 'approved');
    const primary = approved[0] ?? mine[0] ?? null;
    return {
      employee:
        !isOwner && emp?.accountStatus === 'active'
          ? {
              id: emp.id,
              jobTitle: emp.jobTitle,
              departmentId: emp.departmentId ?? null,
              accountStatus: emp.accountStatus,
              hireDate: emp.hireDate ?? null,
            }
          : null,
      vendorId: primary ? primary.id : null,
      vendorIds: mine.map((v) => v.id),
      teamMemberships: isOwner
        ? []
        : teamRows.map((r) => ({
            id: r.id,
            vendorId: r.vendorId,
            vendorName: teamVendorName.get(r.vendorId) ?? null,
            role: r.role,
            permissions: teamEffective.get(r.id) ?? [],
            effectivePermissions: teamEffective.get(r.id) ?? [],
            effectiveStatus: teamRowEffectiveActive(r)
              ? ('active' as const)
              : ('inactive' as const),
            permissionWindows: visibleTeamWindows(r),
            resourceScopes: effectiveResourceScopes(r),
            emergencyDelegation:
              (r.emergencyDelegation as Record<string, unknown> | null) ?? null,
            expiresAt: r.expiresAt ?? null,
          })),
      scopeVendorId,
      scopeVendorName,
      courier: cour
        ? {
            id: cour.id,
            status: cour.status,
            availability: cour.availability,
            /* R56 (NEW-2/NEW-4): the session courier used to carry only id/
           status/availability, so the tasks panel could never show the
           server's last known position and «حسابي» could never show the
           courier's affiliation/vehicle/coverage without a second fetch.
           Carry the same fields GET /couriers/me returns (courierView):
           last known position + age inputs, and the profile fields. */
            lat: cour.lat != null ? Number(cour.lat) : null,
            lng: cour.lng != null ? Number(cour.lng) : null,
            lastLocationAt: cour.lastLocationAt ?? null,
            vehicleType: cour.vehicleType ?? null,
            coverageAreas: cour.coverageAreas ?? [],
            coverageAreasEn: cour.coverageAreasEn ?? null,
            company: cour.company?.trim() ? cour.company.trim() : null,
            affiliationLabel: cour.company?.trim()
              ? `شركة ${cour.company.trim()}`
              : 'حر',
          }
        : null,
    };
  }

  private async token(
    u: User,
    opts: {
      imp?: { impersonatedBy: string; sid?: string | null; tv?: number };
      sid?: string;
      fam?: string;
      authTime?: number;
      binding?: SessionBinding;
    } = {},
  ) {
    // PHASE3-PERF: login/refresh already resolved the binding for
    // the response body — token() only needs employeeId/vendorId
    // claims, so re-resolving it was 4 duplicate queries per mint.
    const b = opts.binding ?? (await this.sessionBinding(u.id, u));
    // Continuous sessions: 10-minute access token bound to a registry
    // session (sid). Impersonation stays session-less (no refresh —
    // it can never renew itself) and is also capped at 10 minutes.
    // Team B (offline logout): non-impersonation tokens carry a random
    // `lo` revocation nonce; only its hash is stored. The client can
    // persist {sub, sid, lo} at an offline logout and complete the server
    // revocation on reconnect (POST /auth/logout-pending) without
    // keeping the bearer token. Best-effort persist: a pre-migration
    // DB (column missing) must not break sign-in — pending logout
    // simply stays unavailable until the migration lands.
    let lo: string | undefined;
    // Only mint `lo` when the registry repo is wired: the guard
    // fail-closes an lo token with no live row, so issuing one
    // without the registry would 401 the fresh session (sid alone
    // still protects it). Pre-migration DB (repo wired, table
    // missing) falls back to the legacy slot below.
    if (!opts.imp && this.logoutNonces) {
      lo = makeLogoutNonce();
      // OFF-18: retry once on transient failure; if it still fails
      // (e.g. pre-migration DB) issue WITHOUT lo rather than an
      // unverifiable nonce, log loudly with a greppable tag, and the
      // client warns at logout that offline revocation may not
      // complete (dnBeginPendingLogout returns false).
      // OFF-02: the registry row is authoritative — one row per
      // mint, so a second device's sign-in cannot invalidate this
      // session's offline logout (the single users slot did). The
      // legacy slot is still written best-effort for the
      // pre-registry fallback in logoutPending. `lo` is issued only
      // when the registry row landed: the guard rejects an lo token
      // with no live row, so issuing one anyway would 401 the fresh
      // session. No registry repo (old mocks) = legacy slot decides.
      let persisted = false;
      for (let attempt = 0; attempt < 2 && !persisted; attempt++) {
        try {
          if (this.logoutNonces) {
            await this.logoutNonces.save(
              this.logoutNonces.create({
                userId: u.id,
                // Sid-primary absorption: bind the nonce to the auth
                // session so logout-pending revokes exactly it.
                sessionId: opts.sid ?? null,
                nonceHash: hashLogoutNonce(lo),
                tokenVersion: u.tokenVersion ?? 0,
                revokedAt: null,
              }),
            );
          }
          try {
            await this.users.update(
              { id: u.id },
              { logoutNonceHash: hashLogoutNonce(lo) },
            );
          } catch {
            if (this.logoutNonces) {
              /* registry landed; slot is legacy-only */
            } else throw new Error('legacy slot persist failed');
          }
          persisted = true;
        } catch (e) {
          if (attempt === 1) {
            console.error(
              '[logout-nonce] OFF-18 persist failed after retry, token issued without lo:',
              redactLogString((e as Error).message),
            );
          }
        }
      }
      if (!persisted) lo = undefined;
    }
    // تدقيق أمني 2026-12-12 — توكن الانتحال كان توكن جلسة كامل بلا
    // انتهاء: لو اتسرّب يفضل حساب الموظف مفتوحًا للأبد. دلوقتي
    // موسوم imp + من انتحل، وينتهي بعد 30 دقيقة، والحارس يمنعه من
    // إجراءات الحساب الحساسة (تغيير كلمة المرور/الخروج/تعديل
    // البيانات/ربط أجهزة إشعارات/انتحال آخر) — شغل الموظف نفسه بس.
    return this.jwt.sign(
      {
        sub: u.id,
        phone: u.phone ?? null,
        role: u.role,
        tv: u.tokenVersion ?? 0,
        typ: 'access',
        ...(opts.sid ? { sid: opts.sid, fam: opts.fam ?? null } : {}),
        auth_time: opts.authTime ?? Date.now(),
        ...(lo ? { lo } : {}),
        employeeId: b.employee?.id ?? null,
        vendorId: b.vendorId,
        // Fix D: bind to the owner's session + tokenVersion so any
        // owner revoke kills this token immediately (guard-checked).
        ...(opts.imp
          ? {
              imp: true,
              impBy: opts.imp.impersonatedBy,
              ...(opts.imp.sid ? { impSid: opts.imp.sid } : {}),
              ...(typeof opts.imp.tv === 'number'
                ? { impTv: opts.imp.tv }
                : {}),
            }
          : {}),
      },
      { expiresIn: jwtExpiresInSeconds() },
    );
  }

  private normCtx(ctx?: string | RequestContext | null): RequestContext {
    if (!ctx) return {};
    return typeof ctx === 'string' ? { ip: ctx } : ctx;
  }

  /** Adv5 P2-3: per-user in-process mutex for session minting, so
   *  parallel sign-ins cannot both read 19 live sessions and both
   *  mint past the 20 cap. Entries delete themselves. */
  private sessionCreateLocks = new Map<string, Promise<void>>();

  /** Mint a registry session + first refresh token (hash-only at
   *  rest). Returns the plaintext refresh token ONCE for delivery
   *  (cookie on web, secure storage on mobile). */
  private async createSession(u: User, ctx: RequestContext) {
    const prev = this.sessionCreateLocks.get(u.id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.sessionCreateLocks.set(u.id, chained);
    await prev;
    try {
      return await this.createSessionLocked(u, ctx);
    } finally {
      release();
      if (this.sessionCreateLocks.get(u.id) === chained)
        this.sessionCreateLocks.delete(u.id);
    }
  }

  private async createSessionLocked(u: User, ctx: RequestContext) {
    const now = new Date();
    const expiresAt =
      sessionExpiry(u.role, now.getTime(), now.getTime()) ??
      new Date(SESSION_NO_EXPIRY_AT.getTime());
    const client = isMobileClient(ctx) ? 'mobile' : 'web';
    const fingerprint = deviceFingerprint(ctx);
    if (!this.sessions || !this.refreshTokens) {
      const sid = crypto.randomUUID();
      return {
        sessionId: sid,
        familyId: sid,
        refreshToken: mintRefreshToken(sid),
        expiresAt,
        client,
      };
    }
    const mint = async (
      sessionsRepo: Repository<AuthSession>,
      refreshRepo: Repository<AuthRefreshToken>,
    ) => {
      const prior = await sessionsRepo
        .find({
          where: { userId: u.id, revokedAt: IsNull() },
          select: {
            id: true,
            fingerprintHash: true,
            ipHash: true,
            lastUsedAt: true,
            createdAt: true,
          },
        })
        .catch(() => [] as AuthSession[]);
      // Auth-extra P2-3: cap live sessions per user; oldest-idle
      // beyond the cap are revoked (LRU), never the one created.
      const MAX_LIVE_SESSIONS = 20;
      const evicted: string[] = [];
      if (prior.length >= MAX_LIVE_SESSIONS) {
        const idleMs = (x: AuthSession) =>
          new Date(x.lastUsedAt ?? x.createdAt ?? 0).getTime();
        const evict = [...prior]
          .sort((a, b) => idleMs(a) - idleMs(b))
          .slice(0, prior.length - MAX_LIVE_SESSIONS + 1);
        for (const old of evict) {
          const upd = await sessionsRepo
            .update(
              { id: old.id, revokedAt: IsNull() },
              { revokedAt: now, revokeReason: 'session-cap' },
            )
            .catch(() => ({ affected: 0 }));
          if ((upd.affected ?? 0) === 1) evicted.push(old.id);
        }
      }
      const sess = await sessionsRepo.save(
        sessionsRepo.create({
          userId: u.id,
          familyId: crypto.randomUUID(),
          client,
          deviceLabel: deviceLabel(ctx),
          fingerprintHash: fingerprint,
          ipHash: ipHash(ctx.ip),
          authTimeAt: now,
          stepUpRequired: false,
          riskReason: null,
          expiresAt,
          lastUsedAt: now,
          revokedAt: null,
          revokeReason: null,
          tokenVersion: u.tokenVersion ?? 0,
        }),
      );
      const refreshToken = mintRefreshToken(sess.id);
      await refreshRepo.save(
        refreshRepo.create({
          sessionId: sess.id,
          familyId: sess.familyId,
          userId: u.id,
          tokenHash: hashRefreshToken(refreshToken),
          generation: 0,
          expiresAt,
          usedAt: null,
          replacedById: null,
        }),
      );
      return { prior, evicted, sess, refreshToken };
    };
    // Adv5 P2-3: with a real DB, cap check + evict + session +
    // refresh commit in ONE transaction under a per-user advisory
    // lock (cross-replica), so the cap cannot be raced and a failed
    // refresh insert cannot orphan a session. Fake repos (unit
    // specs) keep the repository path under the in-process mutex.
    const mgr = this.realManager() as unknown as {
      transaction: (
        fn: (tx: {
          query: (sql: string, p?: unknown[]) => Promise<unknown>;
          getRepository: (e: unknown) => unknown;
        }) => Promise<void>,
      ) => Promise<void>;
    } | null;
    let out: Awaited<ReturnType<typeof mint>>;
    if (mgr) {
      let captured: Awaited<ReturnType<typeof mint>> | null = null;
      await mgr.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `dn-session-create:${u.id}`,
        ]);
        captured = await mint(
          tx.getRepository(AuthSession) as Repository<AuthSession>,
          tx.getRepository(AuthRefreshToken) as Repository<AuthRefreshToken>,
        );
      });
      out = captured!;
    } else {
      out = await mint(this.sessions, this.refreshTokens);
    }
    const { prior, evicted, sess, refreshToken } = out;
    for (const id of evicted) {
      await this.stampLogoutNonces(u.id, id);
      this.closeRealtimeSession(u.id, id, 'session-cap');
    }
    if (evicted.length) {
      await this.notifySecurity(
        u.id,
        'تم إغلاق جلسات قديمة',
        'وصل حسابك للحد الأقصى للجلسات المفتوحة، فأغلقنا أقدم جلسة. لو ده مش أنت، غيّر كلمة المرور وسجّل الخروج من كل الأجهزة.',
      );
    }
    const curIpHash = ipHash(ctx.ip);
    const newDevice =
      prior.length > 0 && !prior.some((x) => x.fingerprintHash === fingerprint);
    const newNetwork =
      prior.length > 0 &&
      !!curIpHash &&
      prior.some((x) => x.ipHash) &&
      !prior.some((x) => x.ipHash === curIpHash);
    if (newDevice || newNetwork) {
      await this.notifySecurity(
        u.id,
        newDevice ? 'تسجيل دخول من جهاز جديد' : 'تسجيل دخول من شبكة جديدة',
        `تم تسجيل الدخول إلى حسابك من ${newDevice ? `جهاز جديد (${deviceLabel(ctx)})` : 'شبكة إنترنت جديدة'}. لو ده مش أنت، غيّر كلمة المرور وسجّل الخروج من كل الأجهزة.`,
      );
    }
    return {
      sessionId: sess.id,
      familyId: sess.familyId,
      refreshToken,
      expiresAt,
      client,
    };
  }

  private async notifySecurity(
    userId: string,
    titleAr: string,
    bodyAr: string,
  ) {
    try {
      if (!this.notifications) return;
      const prep = prepareNotification(userId, 'account', titleAr, bodyAr, {});
      await this.notifications.save(
        this.notifications.create({
          userId,
          type: 'account',
          titleAr: prep.titleAr,
          bodyAr: prep.bodyAr,
          data: prep.data,
        }),
      );
      // P2-3: bell-only meant a compromise alert waited for the
      // next app open. Push too (SSE signal rides sendToUser);
      // allowInactive because refresh-reuse alerts fire exactly
      // when sessions were just revoked. Best-effort.
      try {
        await this.push?.sendToUser(
          userId,
          { title: prep.titleAr, body: prep.bodyAr, tag: 'account-security' },
          { allowInactive: true },
        );
      } catch {
        /* push unconfigured/down — bell row is durable */
      }
    } catch {
      /* best effort — never block auth */
    }
  }

  /** Stamp live logout-nonce rows so no `lo` outlives the session it
   *  could revoke (final merge, sid primary). Best-effort: the sid /
   *  tokenVersion checks already reject the token; a pre-migration
   *  DB must not break logout/revoke. Scope: one session, or the
   *  whole user when sessionId is omitted. */
  private async stampLogoutNonces(userId: string, sessionId?: string | null) {
    try {
      await this.logoutNonces?.update(
        sessionId
          ? { userId, sessionId, revokedAt: IsNull() }
          : { userId, revokedAt: IsNull() },
        { revokedAt: new Date() },
      );
    } catch {
      /* pre-migration DB: sid/tv checks already landed */
    }
  }

  /** Real EntityManager only (fake repos in unit specs have no
   *  dataSource/connection marker and keep the repository path). */
  private realManager(): {
    query: (sql: string, p?: unknown[]) => Promise<unknown>;
    transaction: (fn: (tx: never) => Promise<void>) => Promise<void>;
  } | null {
    const mgr = (
      this.sessions as unknown as
        | {
            manager?: Record<string, unknown>;
          }
        | undefined
    )?.manager;
    if (
      mgr &&
      typeof mgr.query === 'function' &&
      typeof mgr.transaction === 'function' &&
      (mgr.dataSource || mgr.connection)
    ) {
      return mgr as never;
    }
    return null;
  }

  async revokeSessions(
    userId: string,
    reason: string,
    exceptSessionId?: string | null,
  ): Promise<number> {
    if (!this.sessions) return -1;
    const mgr = this.realManager();
    if (mgr) {
      // Fix D: ONE conditional UPDATE instead of snapshot + per-row
      // updates — a session row created after the old snapshot but
      // before the loop finished could survive; now every live row
      // at statement time dies, and one created after it carries
      // the pre-bump tokenVersion and fails guard/refresh equality.
      const rows = (await mgr.query(
        `UPDATE auth_sessions SET "revokedAt" = now(), "revokeReason" = $2, "updatedAt" = now()
          WHERE "userId" = $1 AND "revokedAt" IS NULL
            AND ($3::uuid IS NULL OR id <> $3::uuid)
          RETURNING id`,
        [userId, reason, exceptSessionId ?? null],
      )) as Array<{ id: string }>;
      for (const r of rows) {
        this.closeRealtimeSession(userId, r.id, reason);
        await this.stampLogoutNonces(userId, r.id);
      }
      return rows.length;
    }
    const rows = await this.sessions.find({
      where: { userId, revokedAt: IsNull() },
    });
    const now = new Date();
    let revoked = 0;
    for (const r of rows) {
      if (exceptSessionId && r.id === exceptSessionId) continue;
      const upd = await this.sessions.update(
        { id: r.id, revokedAt: IsNull() },
        { revokedAt: now, revokeReason: reason },
      );
      if ((upd.affected ?? 0) !== 1) continue;
      revoked++;
      // Per-device revoke does not move tokenVersion — close
      // that session's open SSE streams explicitly (the sweep
      // against auth_sessions is the backstop).
      this.closeRealtimeSession(userId, r.id, reason);
      await this.stampLogoutNonces(userId, r.id);
    }
    return revoked;
  }
  async centralRevoke(userId: string, reason: string): Promise<number> {
    const mgr = this.realManager();
    if (mgr) {
      // Fix D: sessions + tokenVersion + nonce stamps commit or
      // roll back together — no window where sessions are dead but
      // tv has not moved (imp/access tokens still live) or the
      // reverse. SSE closes fire after commit. A pre-migration DB
      // (missing table/column) rolls back and falls through to the
      // best-effort sequential path below, whose tv bump is the
      // kill switch that must not be lost.
      try {
        let revokedIds: string[] = [];
        await mgr.transaction(
          async (tx: {
            query: (sql: string, p?: unknown[]) => Promise<unknown>;
          }) => {
            const rows = (await tx.query(
              `UPDATE auth_sessions SET "revokedAt" = now(), "revokeReason" = $2, "updatedAt" = now()
              WHERE "userId" = $1 AND "revokedAt" IS NULL RETURNING id`,
              [userId, reason],
            )) as Array<{ id: string }>;
            revokedIds = rows.map((r) => r.id);
            await tx.query(
              `UPDATE users SET "tokenVersion" = COALESCE("tokenVersion", 0) + 1,
                    "logoutNonceHash" = NULL WHERE id = $1`,
              [userId],
            );
            await tx.query(
              `UPDATE logout_nonces SET "revokedAt" = now()
              WHERE "userId" = $1 AND "revokedAt" IS NULL`,
              [userId],
            );
            // Notify-extra P1-3: a central revoke (logout-all /
            // password reset / refresh reuse) also drops every push
            // subscription — the previous account must not keep
            // pinging a shared device's lock screen.
            await tx.query(
              `DELETE FROM push_subscriptions WHERE "userId" = $1`,
              [userId],
            );
          },
        );
        for (const id of revokedIds)
          this.closeRealtimeSession(userId, id, reason);
        this.closeRealtime(userId, reason);
        return revokedIds.length;
      } catch (e) {
        console.error(
          '[auth] central revoke transaction failed, falling back:',
          redactLogString((e as Error).message),
        );
      }
    }
    const revokedCount = await this.revokeSessions(userId, reason);
    await this.users.increment({ id: userId }, 'tokenVersion', 1);
    // No nonce (registry row or legacy slot) may outlive a central
    // revoke: a pending offline logout completing afterwards must
    // find nothing live to stamp, and the slot must not let a stale
    // nonce claim a later sign-in. Best-effort (pre-migration DB).
    await this.stampLogoutNonces(userId);
    try {
      await this.users.update({ id: userId }, { logoutNonceHash: null });
    } catch {
      /* pre-migration */
    }
    try {
      await this.ds?.query(
        `DELETE FROM push_subscriptions WHERE "userId" = $1`,
        [userId],
      );
    } catch {
      /* pre-migration DB */
    }
    // Global revoke (logout-all, refresh reuse, revoke-all):
    // every open stream of the user closes now, incl. any
    // unbound/impersonation stream the sid closes cannot reach.
    this.closeRealtime(userId, reason);
    return revokedCount;
  }

  private sessionView(r: AuthSession, currentSid?: string | null) {
    return {
      id: r.id,
      client: r.client,
      deviceLabel: r.deviceLabel ?? null,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt ?? null,
      expiresAt: r.expiresAt,
      current: !!currentSid && r.id === currentSid,
      stepUpRequired: !!r.stepUpRequired,
    };
  }
  async listSessions(userId: string, currentSid?: string | null) {
    if (!this.sessions)
      return { sessions: [] as ReturnType<AuthService['sessionView']>[] };
    const rows = await this.sessions.find({
      where: { userId, revokedAt: IsNull() },
      order: { lastUsedAt: 'DESC' },
    });
    const now = Date.now();
    const role =
      (await this.users.findOne({ where: { id: userId } }).catch(() => null))
        ?.role ?? null;
    return {
      sessions: rows
        .filter((r) => !sessionPolicyExpired(role, r, now))
        .map((r) => this.sessionView(r, currentSid)),
    };
  }
  async revokeOwnSession(
    userId: string,
    sessionId: string,
    currentSid?: string | null,
  ) {
    // Adv5 P2-5: revoking ANOTHER device is a tier-1 action like
    // revoke-all; revoking your own current session is just logout.
    if (!currentSid || sessionId !== currentSid)
      await this.assertStepUp(userId, currentSid ?? null);
    if (!UUID_RE.test(sessionId) || !this.sessions)
      throw new NotFoundException('الجلسة غير موجودة');
    const r = await this.sessions.findOne({ where: { id: sessionId, userId } });
    if (!r) throw new NotFoundException('الجلسة غير موجودة');
    let transitioned = false;
    if (!r.revokedAt) {
      const upd = await this.sessions.update(
        { id: r.id, revokedAt: IsNull() },
        { revokedAt: new Date(), revokeReason: 'user-revoke' },
      );
      transitioned = (upd.affected ?? 0) === 1;
    }
    await this.stampLogoutNonces(userId, r.id);
    this.closeRealtimeSession(userId, r.id, 'user-revoke');
    // Repeat revoke of an already-dead session: idempotent success,
    // no duplicate audit row.
    if (transitioned) {
      await this.recordAuthAudit('user.sessions_revoked', userId, {
        outcome: 'succeeded',
        scope: 'device',
        sessionId: r.id,
        reason: 'user-revoke',
      });
    }
    return { revoked: true, id: r.id };
  }
  async revokeOwnSessions(
    userId: string,
    exceptCurrent: boolean,
    currentSid?: string | null,
  ) {
    const count = exceptCurrent
      ? await this.revokeSessions(userId, 'user-revoke-all', currentSid ?? null)
      : await this.centralRevoke(userId, 'user-revoke-all');
    if (count !== 0) {
      await this.recordAuthAudit('user.sessions_revoked', userId, {
        outcome: 'succeeded',
        scope: exceptCurrent ? 'others' : 'all',
        reason: 'user-revoke-all',
        revokedSessions: count > 0 ? count : null,
      });
    }
    return {
      revoked: true,
      scope: exceptCurrent ? ('others' as const) : ('all' as const),
    };
  }

  async assertStepUp(userId: string, sid?: string | null) {
    if (!sid || !this.sessions) {
      throw new ForbiddenException(
        'لازم تأكّد كلمة المرور الأول — STEP_UP_REQUIRED',
      );
    }
    const sess = await this.sessions.findOne({ where: { id: sid, userId } });
    const authTime = sess?.authTimeAt
      ? new Date(sess.authTimeAt).getTime()
      : null;
    const role =
      (await this.users.findOne({ where: { id: userId } }).catch(() => null))
        ?.role ?? null;
    if (
      !sess ||
      sess.revokedAt ||
      sessionPolicyExpired(role, sess) ||
      !stepUpSatisfied({ authTime, stepUpRequired: sess.stepUpRequired })
    ) {
      throw new ForbiddenException(
        'لازم تأكّد كلمة المرور الأول — STEP_UP_REQUIRED',
      );
    }
  }
  async stepUp(
    userId: string,
    sid: string | null | undefined,
    password: string,
  ) {
    const key = `stepup:${userId}`;
    await this.reserveLoginAttempt(key);
    const u = await this.findUserWithHash({ id: userId });
    if (!u || !(await bcrypt.compare(password ?? '', u.passwordHash))) {
      throw new UnauthorizedException('كلمة المرور غير صحيحة');
    }
    await this.clearLoginFailures(key);
    const now = new Date();
    // Phase2 track B: step-up is bound to a live registry session.
    // A no-sid (impersonation/legacy) token must never mint a stepped-up
    // access token — the guard already denies imp step-up, this is
    // defense in depth at the service boundary.
    if (!sid || !this.sessions)
      throw new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
    const sess = await this.sessions.findOne({ where: { id: sid, userId } });
    if (
      !sess ||
      sess.revokedAt ||
      sessionPolicyExpired(u.role, sess, now.getTime())
    ) {
      throw new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
    }
    const fam = sess.familyId;
    const upd = await this.sessions.update(
      { id: sess.id, revokedAt: IsNull() },
      {
        authTimeAt: now,
        stepUpRequired: false,
        riskReason: null,
        lastUsedAt: now,
      },
    );
    if ((upd.affected ?? 0) !== 1)
      throw new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
    return {
      steppedUp: true,
      sessionId: sid,
      token: await this.token(u, { sid, fam, authTime: now.getTime() }),
      accessExpiresIn: jwtExpiresInSeconds(),
    };
  }

  /** Rotate a refresh token: single-use, hash-only (continuous
   *  login — no periodic password, no inactivity logout while the
   *  opt-in idle/cap env vars are unset). Reuse after the
   *  concurrent-tab leeway revokes the family centrally.
   *  Phase2 track B channel binding: `channel` is where the token
   *  ARRIVED ('cookie' web / 'body' mobile) and must match the
   *  session's client kind fixed at sign-in. A web session's token
   *  can therefore never be redeemed — or re-issued — through the
   *  body, so flipping x-dn-client to 'mobile' (e.g. from XSS on the
   *  web origin, cookie auto-attached) cannot exfiltrate the
   *  HttpOnly refresh token into JS-readable form. */
  async refresh(
    presented: string | null | undefined,
    ctxIn?: string | RequestContext | null,
    channel?: 'cookie' | 'body',
  ) {
    const ctx = this.normCtx(ctxIn);
    const parsed = parseRefreshToken(presented);
    const dead = () =>
      new UnauthorizedException('انتهت جلستك — سجّل دخولك مرة أخرى');
    // No token at all = guest boot probe, not a failure to budget.
    if (!parsed || !presented || !this.sessions || !this.refreshTokens)
      throw dead();
    // Auth-extra P2-4: the failure key used to embed the
    // attacker-chosen sid, so every forged sid minted a fresh
    // lockout-counter row (unbounded growth) and no budget ever
    // accumulated. Budget failures per IP first; the per-session
    // budget applies only once a real token row is found.
    const ipFailKey = `refresh-ip:${ctx.ip ?? 'unknown'}`;
    await this.assertFailureBudget(ipFailKey, 60);
    let sessFailKey: string | null = null;
    const fail = () => {
      this.recordFailure(ipFailKey);
      if (sessFailKey) this.recordFailure(sessFailKey);
      return dead();
    };
    const row = await this.refreshTokens.findOne({
      where: { tokenHash: hashRefreshToken(presented) },
    });
    if (!row || row.sessionId !== parsed.sessionId) throw fail();
    sessFailKey = `refresh:${row.sessionId}`;
    await this.assertFailureBudget(sessFailKey);
    const sess = await this.sessions.findOne({ where: { id: row.sessionId } });
    if (!sess || sess.revokedAt || sess.userId !== row.userId) throw fail();
    const wantChannel = channel ?? (isMobileClient(ctx) ? 'body' : 'cookie');
    const sessChannel = sess.client === 'mobile' ? 'body' : 'cookie';
    if (wantChannel !== sessChannel) throw fail();
    const now = new Date();
    // Burned generation (password change / logout-device stamp
    // usedAt AND expiresAt = burn instant): dead immediately, no
    // grace redemption. A merely ROTATED row keeps expiresAt =
    // session expiry, strictly after usedAt, so grace/reuse logic
    // below still applies. This distinction is what lets the
    // policy check below ignore a legacy stored expiry without
    // resurrecting burned tokens inside the leeway.
    if (
      row.usedAt &&
      new Date(row.expiresAt).getTime() <= new Date(row.usedAt).getTime()
    ) {
      throw fail();
    }
    // Grace claim: a presentation of an already-rotated token inside
    // the leeway is a tab race, but each such redemption forks a new
    // live branch — cap them atomically so one token cannot branch
    // unboundedly. Past the cap: 401 for that presentation only, no
    // central revoke (shared-cookie tabs retry with the newest cookie).
    // Account-state refusals BEFORE claiming/burning the presented
    // generation (suspended-reconnect regression): a suspended or
    // unverified account reconnecting must not burn its refresh
    // token, or the post-unsuspend retry reads as refresh-reuse
    // past the leeway and central-revokes every device. Same for a
    // configured absolute cap. The atomic claim below still decides
    // concurrent presentations of one generation.
    const u = await this.users.findOne({ where: { id: row.userId } });
    if (!u || effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active')
      throw fail();
    // Fix D: session minted under an older tokenVersion (login
    // racing logout-all/password-change/reuse-revoke) must not
    // refresh into the new version. Null = pre-migration row.
    if (
      sess.tokenVersion != null &&
      sess.tokenVersion !== (u.tokenVersion ?? 0)
    ) {
      throw fail();
    }
    if (
      !u.emailVerified &&
      !u.phoneVerified &&
      u.role !== 'admin' &&
      !(await this.hasActiveEmployee(u.id))
    )
      throw dead();
    // Idle window + absolute cap (both opt-in via env only; unset =
    // disabled for every role incl. admin): with neither configured
    // the session never expires by inactivity/age, however old
    // createdAt/lastUsedAt/stored expiresAt are — the stored column
    // alone no longer kills a refresh. Checked BEFORE claiming the
    // generation, so a policy-expired presentation burns nothing.
    if (sessionPolicyExpired(u.role, sess, now.getTime())) throw fail();
    const createdMs = sess.createdAt
      ? new Date(sess.createdAt).getTime()
      : now.getTime();
    const expiresAt = sessionExpiry(u.role, createdMs, now.getTime());
    if (!expiresAt) throw fail();
    const claimGrace = async (): Promise<boolean> => {
      // Auth-extra P2-2: the per-row cap (3) let branches multiply
      // tree-wise — each grace branch rotated and opened a fresh
      // 3-branch window (4 -> 16 -> 64 live tokens). Cap grace at
      // the SESSION family level too (atomic limiter reserve: 3 per
      // 10 minutes, one access-token cycle) and bound parallel live
      // branches outright. Past either cap: 401 for that
      // presentation only, no central revoke (tab retries newest).
      const familyOk = await this.limiter.reserve(
        `grace:${sess.id}`,
        REFRESH_GRACE_MAX_REDEMPTIONS,
        10 * 60 * 1000,
      );
      if (!familyOk) return false;
      const live = await this.refreshTokens!.find({
        where: { sessionId: sess.id, usedAt: IsNull() },
        select: { id: true },
      }).catch(() => [] as AuthRefreshToken[]);
      if (live.length >= 8) return false;
      const r = await this.refreshTokens!.increment(
        {
          id: row.id,
          graceRedemptions: LessThan(REFRESH_GRACE_MAX_REDEMPTIONS),
        },
        'graceRedemptions',
        1,
      );
      return ((r as { affected?: number })?.affected ?? 0) === 1;
    };
    let grace = false;
    if (row.usedAt) {
      const age = now.getTime() - new Date(row.usedAt).getTime();
      if (age > REFRESH_REUSE_LEEWAY_MS) {
        // Atomic claim: concurrent presentations of the same burned
        // generation race here — only the winner (the conditional
        // session revoke) central-revokes, audits and notifies, so
        // one reuse event never duplicates audit rows/notifications.
        const claim = await this.sessions.update(
          { id: sess.id, revokedAt: IsNull() },
          { revokedAt: now, revokeReason: 'refresh-reuse' },
        );
        if ((claim.affected ?? 0) !== 1) throw fail();
        await this.centralRevoke(row.userId, 'refresh-reuse');
        await this.recordAuthAudit('user.refresh_reuse_detected', row.userId, {
          outcome: 'succeeded',
          scope: 'all',
          sessionId: sess.id,
          generation: row.generation ?? null,
          reason: 'refresh-reuse',
        });
        await this.notifySecurity(
          row.userId,
          'تم إيقاف جلسات حسابك لحمايته',
          'رصدنا إعادة استخدام رمز جلسة قديم، فأوقفنا كل الجلسات. سجّل دخولك من جديد، ولو ده مش أنت غيّر كلمة المرور فورًا.',
        );
        throw fail();
      }
      if (!(await claimGrace())) throw fail();
      grace = true;
    } else {
      const claimed = await this.refreshTokens.update(
        { id: row.id, usedAt: IsNull() },
        { usedAt: now },
      );
      if ((claimed.affected ?? 0) !== 1) {
        const again = await this.refreshTokens.findOne({
          where: { id: row.id },
        });
        if (
          !again?.usedAt ||
          now.getTime() - new Date(again.usedAt).getTime() >
            REFRESH_REUSE_LEEWAY_MS ||
          !(await claimGrace())
        ) {
          throw fail();
        }
        grace = true;
      }
    }
    const fp = deviceFingerprint(ctx);
    // Auth-extra P2-9: network-bucket change is a risk signal too
    // (ipHash was stored but never compared). Ordinary use continues;
    // sensitive actions step up. /24 bucketing absorbs carrier churn.
    const curIpHash = ipHash(ctx.ip);
    const fpChanged = !!sess.fingerprintHash && sess.fingerprintHash !== fp;
    const ipChanged = !!sess.ipHash && !!curIpHash && sess.ipHash !== curIpHash;
    const risky = fpChanged || ipChanged;
    const nextToken = mintRefreshToken(sess.id);
    const next = await this.refreshTokens.save(
      this.refreshTokens.create({
        sessionId: sess.id,
        familyId: sess.familyId,
        userId: u.id,
        tokenHash: hashRefreshToken(nextToken),
        generation: (row.generation ?? 0) + 1,
        expiresAt,
        usedAt: null,
        replacedById: null,
        graceRedemptions: 0,
      }),
    );
    // Retention: the used row's expiry extends to the session's, so
    // reuse detection survives as long as the session does (it used
    // to be pruned at its original expiry while the session slid on).
    await this.refreshTokens.update(
      { id: row.id },
      { expiresAt, ...(grace ? {} : { replacedById: next.id }) },
    );
    // Conditional on still-live: a revoke landing mid-refresh wins;
    // burn the just-minted token instead of resurrecting the session.
    const upd = await this.sessions.update(
      { id: sess.id, revokedAt: IsNull() },
      {
        expiresAt,
        lastUsedAt: now,
        ipHash: ipHash(ctx.ip) ?? sess.ipHash,
        ...(risky
          ? {
              stepUpRequired: true,
              riskReason: fpChanged ? 'fingerprint-change' : 'network-change',
            }
          : {}),
      },
    );
    if ((upd.affected ?? 0) !== 1) {
      await this.refreshTokens.update(
        { id: next.id },
        { usedAt: now, expiresAt: now },
      );
      throw fail();
    }
    // Fix D: a central revoke landing mid-refresh bumps tv after
    // the check above; re-read before returning so refresh never
    // hands back a usable pair for a just-revoked version (the
    // access token would already fail the guard's tv check, and
    // the next refresh the session-tv check — burn now instead).
    const uNow = await this.users
      .findOne({
        where: { id: u.id },
        select: {
          id: true,
          tokenVersion: true,
          status: true,
          statusExpiresAt: true,
        },
      })
      .catch(() => null);
    // Adversarial audit2 (2026-12-21): the re-read caught to null
    // and `uNow &&` let a DB failure wave the refresh through —
    // a central revoke landing mid-refresh behind a transient
    // error still handed back a live pair. Fail closed: an
    // unreadable row burns the minted token like a revoke.
    if (
      !uNow ||
      (uNow.tokenVersion ?? 0) !== (u.tokenVersion ?? 0) ||
      effectiveAccountStatus(uNow.status, uNow.statusExpiresAt) !== 'active'
    ) {
      await this.refreshTokens.update(
        { id: next.id },
        { usedAt: now, expiresAt: now },
      );
      throw fail();
    }
    const b = await this.sessionBinding(u.id, u);
    return {
      id: u.id,
      phone: u.phone ?? null,
      email: u.email ?? null,
      fullName: u.fullName,
      role: u.role,
      gender: u.gender ?? null,
      preferredLang: u.preferredLang ?? null,
      mustChangePassword: u.mustChangePassword ?? false,
      token: await this.token(u, {
        sid: sess.id,
        fam: sess.familyId,
        authTime: sess.authTimeAt
          ? new Date(sess.authTimeAt).getTime()
          : undefined,
        binding: b,
      }),
      refreshToken: nextToken,
      sessionId: sess.id,
      sessionClient: sess.client === 'mobile' ? 'mobile' : 'web',
      refreshExpiresAt: expiresAt,
      accessExpiresIn: jwtExpiresInSeconds(),
      stepUpRequired: risky || !!sess.stepUpRequired,
      ...b,
    };
  }

  private async authPayload(
    u: User,
    method: LoginAuditMethod = 'phone',
    extra: {
      impersonatedBy?: string;
      impersonatedByName?: string;
      impSid?: string | null;
      impTv?: number;
      ctx?: RequestContext;
    } = {},
  ) {
    const b = await this.sessionBinding(u.id, u);
    await this.logLogin(u, b, method, extra);
    if (extra.impersonatedBy) {
      return {
        id: u.id,
        phone: u.phone ?? null,
        email: u.email ?? null,
        fullName: u.fullName,
        role: u.role,
        token: await this.token(u, {
          imp: {
            impersonatedBy: extra.impersonatedBy,
            sid: extra.impSid,
            tv: extra.impTv,
          },
          binding: b,
        }),
        accessExpiresIn: jwtExpiresInSeconds(),
        gender: u.gender ?? null,
        mustChangePassword: u.mustChangePassword ?? false,
        ...b,
      };
    }
    const sess = await this.createSession(u, extra.ctx ?? {});
    return {
      id: u.id,
      phone: u.phone ?? null,
      email: u.email ?? null,
      fullName: u.fullName,
      role: u.role,
      token: await this.token(u, {
        sid: sess.sessionId,
        fam: sess.familyId,
        binding: b,
      }),
      refreshToken: sess.refreshToken,
      sessionId: sess.sessionId,
      sessionClient: sess.client,
      refreshExpiresAt: sess.expiresAt,
      accessExpiresIn: jwtExpiresInSeconds(),
      stepUpRequired: false,
      gender: u.gender ?? null,
      mustChangePassword: u.mustChangePassword ?? false,
      ...b,
    };
  }

  /** سجّل دخولًا ناجحًا واحدًا. أفضل جهد فقط: فشل كتابة السجل
   *  (قاعدة بيانات متعثرة، عمود غير موجود بعد) لا يكسر الدخول
   *  أبدًا — يُسجَّل في سجل الخادم ويكمل الدخول. لا كلمة مرور
   *  ولا رمز ولا توكن في الصف أبدًا. */
  private async logLogin(
    u: User,
    b: SessionBinding,
    method: LoginAuditMethod,
    extra: { impersonatedBy?: string; impersonatedByName?: string } = {},
  ): Promise<void> {
    try {
      let customRoleName: string | null = null;
      if (u.customRoleId) {
        // نفس التسامح في rbac: قد يحمل الصف اسم الدور لا UUID.
        const r = await this.roles.findOne({
          where: customRoleWhere(u.customRoleId),
        });
        customRoleName = r?.name ?? null;
      }
      await this.audit.save(
        this.audit.create(
          buildLoginAuditRow({
            userId: u.id,
            fullName: u.fullName,
            role: u.role,
            customRoleName,
            jobTitle: b.employee?.jobTitle ?? null,
            method,
            impersonatedBy: extra.impersonatedBy ?? null,
            impersonatedByName: extra.impersonatedByName ?? null,
          }),
        ),
      );
    } catch (e) {
      console.error(
        '[audit-login] failed:',
        redactLogString((e as Error).message),
      );
    }
  }
  private makeCode() {
    // تدقيق أمني 2026-12-12: Math.random قابل للتنبؤ — كود التفعيل
    // لازم من مولّد تشفيري.
    return String(crypto.randomInt(100000, 1000000));
  }

  /** R35 (S11-D-11) — login attempt limiting. Failed logins are counted
   *  per identifier (phone / email / employee id) in a 15-minute window;
   *  5 failures lock that identifier out for the rest of the window
   *  (429); a successful login clears the count. OTP codes carry their
   *  own persistent counter on the OtpCode row (see assertOtpAttempts).
   *  Phase6 Team C: counting rides sharedLimiter() — in-process with
   *  the historical semantics by default, one Redis budget for all
   *  replicas when SCALE_RATE_LIMIT_REDIS is on (before, the lockout
   *  multiplied by replica count and reset on every restart). Keys are
   *  hashed before Redis, so no phone/email sits there in cleartext. */
  // Fix D: with SCALE_RATE_LIMIT_REDIS on, the Redis limiter (one
  // budget for all replicas); otherwise DB-backed counters shared
  // by every replica + surviving restarts (scale flags stay OFF by
  // default — this only removes the per-process multiplication).
  // Fake repos (unit specs, no real manager) keep in-process.
  private limiter = (() => {
    const cfg = resolveScaleConfig();
    if (cfg.rateLimitRedis && cfg.redisUrl) return sharedLimiter();
    const mgr = (
      this.users as unknown as {
        manager?: Record<string, unknown>;
      }
    )?.manager;
    if (
      mgr &&
      typeof mgr.query === 'function' &&
      (mgr.dataSource || mgr.connection)
    ) {
      const query: LimiterQuery = (mgr.query as LimiterQuery).bind(
        mgr,
      ) as LimiterQuery;
      return new DbSharedLimiter(query);
    }
    return sharedLimiter();
  })();
  private static readonly LOGIN_MAX_ATTEMPTS = 5;
  private static readonly LOGIN_WINDOW_MS = 15 * 60 * 1000;
  /** R3-D123: حجز خانة المحاولة ذرّيًا قبل bcrypt. أول 5 محاولات في
   *  النافذة تُفحص كلماتها، والسادسة فأكثر 429 فورًا حتى وهي متزامنة
   *  (in-process: جسم reserve متزامن بلا await بين الفحص والزيادة؛
   *  Redis: سكربت Lua واحد). نجاح واحد يصفّر العداد، ومحاولة بكلمة
   *  صحيحة محجوبة لسبب آخر تُحرَّر خاناتها بـreleaseLoginAttempt. */
  private async reserveLoginAttempt(
    key: string,
    limit = AuthService.LOGIN_MAX_ATTEMPTS,
  ) {
    const ok = await this.limiter.reserve(
      `login:${key}`,
      limit,
      AuthService.LOGIN_WINDOW_MS,
    );
    if (!ok) {
      throw new HttpException(
        'محاولات دخول كثيرة جدًا — حاول مرة أخرى بعد 15 دقيقة',
        429,
      );
    }
  }
  /** Team L (lockout DoS): the 5-failure budget used to be keyed by
   *  identifier alone, so anyone who knew a victim's email/phone
   *  could lock the victim out at will, forever, 5 guesses at a time.
   *  The tight budget is now identifier+IP (an attacker locks only
   *  his own address); a looser global identifier cap (20/15 min)
   *  still stops distributed guessing across IPs. Without an IP
   *  (internal callers) the identifier key alone applies, as before. */
  /** Auth-extra P2-1: ONE budget per ACCOUNT, not per identifier.
   *  The account is resolved first, so phone login, email login and
   *  the admin alias all draw from the same global counter (before:
   *  phone+email each had 20/15min = 40 for one account). Unknown
   *  identifiers keep an identifier-keyed budget (dummy compare
   *  still runs). The tight per-IP budget (5) still throws 429; the
   *  global account cap (20) no longer blocks a CORRECT password —
   *  a distributed attacker could otherwise keep the owner locked
   *  out forever. When the global cap is exhausted the attempt is
   *  tarpitted and only a correct password passes (wrong = 429);
   *  per-IP budgets still bound guessing from any one address. */
  private async reserveLoginBudget(
    accountId: string | null,
    identKey: string,
    ip?: string,
  ): Promise<{ keys: string[]; globalExhausted: boolean; base: string }> {
    const base = accountId ? `acct:${accountId}` : identKey;
    const cleanIp = (ip ?? '').trim();
    if (!cleanIp) {
      await this.reserveLoginAttempt(base);
      return { keys: [base], globalExhausted: false, base };
    }
    const ipKey = `${base}|ip:${cleanIp}`;
    await this.reserveLoginAttempt(ipKey);
    const globalOk = await this.limiter.reserve(
      `login:${base}`,
      AuthService.LOGIN_MAX_ATTEMPTS * 4,
      AuthService.LOGIN_WINDOW_MS,
    );
    return {
      keys: globalOk ? [ipKey, base] : [ipKey],
      globalExhausted: !globalOk,
      base,
    };
  }
  /** Delay applied when the global account cap is exhausted, so
   *  distributed guessing past the cap is slow even though a correct
   *  password is never refused by the cap alone. */
  private async loginTarpit(globalExhausted: boolean): Promise<void> {
    if (!globalExhausted) return;
    const raw = process.env.AUTH_LOGIN_TARPIT_MS;
    const ms =
      raw !== undefined
        ? Math.max(0, Math.min(10_000, Number(raw) || 0))
        : process.env.NODE_ENV === 'test'
          ? 0
          : 1000;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  }
  private loginFailure(globalExhausted: boolean, message: string): Error {
    return globalExhausted
      ? new HttpException(
          'محاولات دخول كثيرة جدًا — حاول مرة أخرى بعد 15 دقيقة',
          429,
        )
      : new UnauthorizedException(message);
  }
  private async releaseLoginAttempts(keys: string[]) {
    for (const k of keys) await this.releaseLoginAttempt(k);
  }
  private async clearLoginAttempts(keys: string[]) {
    for (const k of keys) await this.clearLoginFailures(k);
  }
  /** تحرير خانة محاولة لم تكن إخفاق كلمة مرور (كلمة صحيحة وحساب
   *  غير مفعّل/موقوف، أو مستخدم غير موجود في changePassword). */
  private async releaseLoginAttempt(key: string) {
    await this.limiter.release(`login:${key}`);
  }
  private async clearLoginFailures(key: string) {
    await this.limiter.clear(`login:${key}`);
  }
  /** Failure-only budget (refresh): peek without reserving, record
   *  only on failure. Reserving on every refresh made >5 concurrent
   *  tab refreshes 429 each other before any could clear on success;
   *  a 256-bit token needs no guessing budget, only abuse damping.
   *  Phase6: shared via sharedLimiter() like the lockout above. */
  private async assertFailureBudget(key: string, limit = 20) {
    const n = await this.limiter.count(
      `login:${key}`,
      AuthService.LOGIN_WINDOW_MS,
    );
    if (n >= limit) {
      throw new HttpException(
        'محاولات كثيرة جدًا — حاول مرة أخرى بعد 15 دقيقة',
        429,
      );
    }
  }
  private recordFailure(key: string) {
    // Fire-and-forget by design (callers throw synchronously); the
    // in-process limiter counts synchronously, Redis mode lands
    // within a round trip — this is abuse damping, not a guess gate.
    void this.limiter.reserve(
      `login:${key}`,
      Number.MAX_SAFE_INTEGER,
      AuthService.LOGIN_WINDOW_MS,
    );
  }

  /** R35 (S11-D-11 / D-67) — OTP attempt limiting. A code that already
   *  collected 5 wrong guesses is dead: the caller must request a new
   *  one. Applied to every verify path (verifyOtp, verifyPhoneOtp,
   *  verifyEmail). */
  private assertOtpAttempts(otp: OtpCode) {
    if (otp.attempts >= 5) {
      throw new BadRequestException('محاولات خاطئة كثيرة — اطلب كودًا جديدًا');
    }
  }

  /** تدقيق أمني 2026-12-12 — حجز محاولة التخمين ذرّيًا قبل المقارنة:
   *  كان الفحص (attempts>=5) ثم الزيادة بعد bcrypt بقراءة-تعديل-حفظ،
   *  فعشرات التخمينات المتزامنة تعدي الفحص كله قبل ما أي زيادة
   *  تتسجل. دلوقتي UPDATE مشروط واحد (attempts<5 وغير مستخدم)
   *  بيحجز الخانة: 5 محاولات بس بتتقارن فعلًا مهما كان التزامن. */
  private async reserveOtpAttempt(otp: OtpCode): Promise<void> {
    this.assertOtpAttempts(otp);
    const r = await this.otps.update(
      { id: otp.id, usedAt: IsNull(), attempts: LessThan(5) },
      { attempts: () => '"attempts" + 1' },
    );
    if ((r.affected ?? 0) !== 1) {
      throw new BadRequestException('محاولات خاطئة كثيرة — اطلب كودًا جديدًا');
    }
  }

  /** Team L (pre-hijack) — credentials from a re-registration of an
   *  unverified account, bound to the issued code row (entities.ts). */
  private pendingOf(dto: {
    password: string;
    fullName: string;
    phone: string;
    gender?: string | null;
  }) {
    return bcrypt.hash(dto.password, 10).then((pendingPasswordHash) => ({
      pendingPasswordHash,
      pendingFullName: dto.fullName,
      pendingPhone: dto.phone,
      pendingGender: normalizeGender(dto.gender as never) ?? null,
    }));
  }

  /** Dynamic-API audit P2-9 (2026-12-21): a plain resend issued a
   *  code WITHOUT the pending credential, silently discarding the
   *  password set at re-registration — the user then verified into
   *  the OLD password (or a mismatch loop). Resends carry the
   *  latest code's pending credential forward unchanged. */
  private async pendingCarry(where: { email?: string; phone?: string }) {
    const latest = await this.otps
      .findOne({
        where: { ...where, purpose: 'activation' },
        order: { createdAt: 'DESC' },
      })
      .catch(() => null);
    if (!latest?.pendingPasswordHash) return undefined;
    return {
      pendingPasswordHash: latest.pendingPasswordHash,
      pendingFullName: latest.pendingFullName ?? '',
      pendingPhone: latest.pendingPhone ?? '',
      pendingGender: latest.pendingGender ?? null,
    };
  }

  /** Auth-extra P1-1 (2026-12-21) — phone holding tiers. No SMS
   *  provider is connected (no paid SMS), so an email-verified holder
   *  can never become phoneVerified, and verifying YOUR OWN email
   *  proves nothing about a number. The old rule let a later
   *  email-verified claimant detach an email-verified holder
   *  instantly, silently — i.e. steal a customer/vendor/courier
   *  number (their role is 'customer'; vendor/courier is a linked
   *  record) with any inbox. Now:
   *  - fully unproven holder (neither email- nor phone-verified,
   *    plain customer, no active-employee vouch): detached
   *    immediately as before, but now NOTIFIED;
   *  - soft holder (email-verified, phone unverified): NEVER
   *    detached instantly. A PhoneClaim opens, the holder is
   *    notified in-app, and the number moves only after a 7-day
   *    objection period with no objection from the holder
   *    (POST /auth/phone-claim/object), whatever the claimant proved
   *    short of owner resolution;
   *  - phone-verified / non-customer / vouched holder: never
   *    detached, no claim (400 as before). */
  static readonly PHONE_CLAIM_OBJECTION_MS = 7 * 24 * 60 * 60 * 1000;
  static readonly PHONE_CLAIM_OBJECTED_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

  private async phoneHolder(
    phone: string,
    exceptUserId?: string,
  ): Promise<{
    owner: User | null;
    kind: 'free' | 'unproven' | 'soft' | 'proven';
  }> {
    const owner = await this.users.findOne({ where: { phone } });
    if (!owner || owner.id === exceptUserId)
      return { owner: null, kind: 'free' };
    if (
      owner.phoneVerified ||
      owner.role !== 'customer' ||
      (await this.hasActiveEmployee(owner.id)) ||
      // Adv5 P1-3: active activity-team member, activity owner (any
      // approval state) or courier with a record (even suspended)
      // is vouched by that relation — never soft/unproven.
      (await this.hasPlatformRelation(owner.id))
    )
      return { owner, kind: 'proven' };
    return { owner, kind: owner.emailVerified ? 'soft' : 'unproven' };
  }

  /** Adv5 P1-3: does this user hold a platform relation that vouches
   *  for his number — active activity-team membership, ownership of
   *  any activity, or a courier record in any state? Fails CLOSED
   *  (treated as vouched) if a lookup errors, so a transient failure
   *  can never detach a real trader's number. */
  private async hasPlatformRelation(userId: string): Promise<boolean> {
    try {
      const team = this.teamMembers
        ? await this.teamMembers.find({ where: { userId } })
        : [];
      if ((team ?? []).some((m) => teamMembershipActive(m))) return true;
      const vendor = this.vendors
        ? await this.vendors.findOne({ where: { ownerId: userId } })
        : null;
      if (vendor) return true;
      const courier = this.couriers
        ? await this.couriers.findOne({ where: { userId } })
        : null;
      return !!courier;
    } catch {
      return true;
    }
  }

  /** Detach ONLY a fully unproven holder (conditional update, so a
   *  stale entity save can never resurrect tokenVersion/password —
   *  auth-extra P2-6). Returns true when the number is free to bind. */
  private async detachUnprovenPhone(
    phone: string,
    exceptUserId?: string,
  ): Promise<boolean> {
    const { owner, kind } = await this.phoneHolder(phone, exceptUserId);
    if (kind === 'free') return true;
    if (kind !== 'unproven' || !owner) return false;
    const upd = await this.users.update(
      { id: owner.id, phone },
      { phone: null },
    );
    if ((upd.affected ?? 0) !== 1) return false;
    await this.notifySecurity(
      owner.id,
      'تم فصل رقم الموبايل عن حسابك',
      'رقم الموبايل المسجّل في حسابك غير المفعّل اتفصل عنه لأن صاحب الرقم سجّل بيه. لو الرقم ده بتاعك، فعّل حسابك بالإيميل واطلب الرقم من حسابك.',
    );
    await this.recordAuthAudit('user.phone_detached', owner.id, {
      outcome: 'succeeded',
      reason: 'unproven-holder',
    });
    return true;
  }

  /** True when the number is held only softly: a new registration
   *  may proceed WITHOUT storing the number yet; it rides the code
   *  as pending and becomes a claim (not a detach) at verification. */
  private async phoneSoftHeld(phone: string, exceptUserId?: string) {
    const { kind } = await this.phoneHolder(phone, exceptUserId);
    return kind === 'soft';
  }

  /** Notify a soft holder that someone is claiming his number
   *  (registration attempt), at most once a day per number so the
   *  notice itself cannot be used to spam him. */
  private async notifyPhoneClaimAttempt(phone: string): Promise<void> {
    const { owner, kind } = await this.phoneHolder(phone);
    if (kind !== 'soft' || !owner) return;
    const first = await this.limiter
      .claimOnce(`phone-claim-notify:${phone}`, 24 * 60 * 60 * 1000)
      .catch(() => false);
    if (!first) return;
    await this.notifySecurity(
      owner.id,
      'حد بيحاول يسجّل برقم موبايلك',
      'فيه حساب بيحاول يربط رقم موبايلك المسجّل عندنا بحسابه. رقمك لسه معاك ومش هيتنقل من غير فترة اعتراض وإشعار رسمي هنا. لو الرقم مش بتاعك، تجاهل الرسالة.',
    );
  }

  private phoneClaimView(c: PhoneClaim) {
    return {
      id: c.id,
      phone: c.phone,
      status: c.status,
      proofType: c.proofType,
      objectionDeadline: c.objectionDeadline,
      createdAt: c.createdAt,
    };
  }

  /** Open (or reuse) a claim against a soft holder. Returns the
   *  claim view, {status:'approved'} when a prior claim's objection
   *  period already elapsed and finalisation bound the number, or
   *  null when no claim is possible (proven holder / no repo). */
  async openPhoneClaim(
    phone: string,
    claimantId: string,
    proofType: string,
  ): Promise<ReturnType<AuthService['phoneClaimView']> | null> {
    const { owner, kind } = await this.phoneHolder(phone, claimantId);
    if (kind !== 'soft' || !owner || !this.phoneClaims) return null;
    const pending = await this.phoneClaims.findOne({
      where: { phone, status: 'pending' },
    });
    if (pending) {
      if (
        pending.claimantId === claimantId &&
        new Date(pending.objectionDeadline).getTime() <= Date.now()
      ) {
        const done = await this.finalizePhoneClaim(claimantId);
        if (done?.status === 'approved') return done;
      }
      return this.phoneClaimView(pending);
    }
    // A recent objection blocks re-claiming the same number for a
    // cooldown, so claims cannot harass the holder weekly.
    const objected = await this.phoneClaims.findOne({
      where: { phone, status: 'objected' },
      order: { createdAt: 'DESC' },
    });
    if (
      objected?.resolvedAt &&
      Date.now() - new Date(objected.resolvedAt).getTime() <
        AuthService.PHONE_CLAIM_OBJECTED_COOLDOWN_MS
    ) {
      return this.phoneClaimView(objected);
    }
    const claim = await this.phoneClaims.save(
      this.phoneClaims.create({
        phone,
        claimantId,
        holderId: owner.id,
        status: 'pending',
        proofType,
        objectionDeadline: new Date(
          Date.now() + AuthService.PHONE_CLAIM_OBJECTION_MS,
        ),
        resolvedAt: null,
      }),
    );
    const deadlineAr = new Date(claim.objectionDeadline).toLocaleDateString(
      'ar-EG',
    );
    await this.notifySecurity(
      owner.id,
      'طلب نقل رقم موبايلك — عندك حق الاعتراض',
      `فيه حساب موثّق طالب يربط رقم موبايلك المسجّل عندنا بحسابه. الرقم مش هيتنقل قبل ${deadlineAr}، ولو الرقم بتاعك افتح التطبيق واعترض على الطلب قبل التاريخ ده وهيقف فورًا. لو ما اعترضتش، الرقم هيتنقل للحساب التاني بعد فترة الاعتراض.`,
    );
    await this.recordAuthAudit('user.phone_claim_opened', owner.id, {
      outcome: 'started',
      claimId: claim.id,
      proofType,
    });
    return this.phoneClaimView(claim);
  }

  /** Holder objects: the claim dies immediately, number stays. */
  async objectPhoneClaim(holderId: string, claimId?: string | null) {
    // Adv5 P2-10a: a non-UUID claimId must never reach Postgres as a
    // uuid cast (500) — same answer as "no open claim".
    if (claimId && !UUID_RE.test(claimId))
      throw new BadRequestException('لا يوجد طلب نقل رقم مفتوح');
    if (!this.phoneClaims)
      throw new BadRequestException('لا يوجد طلب نقل رقم مفتوح');
    const claim = await this.phoneClaims.findOne({
      where: claimId
        ? { id: claimId, holderId, status: 'pending' }
        : { holderId, status: 'pending' },
      order: { createdAt: 'DESC' },
    });
    if (!claim) throw new BadRequestException('لا يوجد طلب نقل رقم مفتوح');
    const upd = await this.phoneClaims.update(
      { id: claim.id, status: 'pending' },
      { status: 'objected', resolvedAt: new Date() },
    );
    if ((upd.affected ?? 0) !== 1)
      throw new BadRequestException('لا يوجد طلب نقل رقم مفتوح');
    await this.notifySecurity(
      claim.claimantId,
      'صاحب الرقم اعترض على طلب النقل',
      'صاحب حساب الرقم اللي طلبته اعترض، فالرقم هيفضل معاه. لو الرقم بتاعك فعلًا، تواصل مع الإدارة لإثبات الملكية.',
    );
    await this.recordAuthAudit('user.phone_claim_objected', holderId, {
      outcome: 'succeeded',
      claimId: claim.id,
    });
    return { objected: true, claimId: claim.id };
  }

  /** Finalise a claim whose objection period elapsed without an
   *  objection: detach the holder (conditional) and bind the
   *  claimant, notifying both. Safe to call repeatedly / from the
   *  scheduler sweep. */
  async finalizePhoneClaim(claimantId: string) {
    if (!this.phoneClaims) return null;
    const claim = await this.phoneClaims.findOne({
      where: { claimantId, status: 'pending' },
      order: { createdAt: 'DESC' },
    });
    if (!claim) return null;
    if (new Date(claim.objectionDeadline).getTime() > Date.now())
      return this.phoneClaimView(claim);
    // Adv5 P1-1: validate the CLAIMANT first, before any write. The
    // old order detached the holder, then discovered a missing /
    // suspended / already-numbered claimant — the holder lost his
    // number with no notice and it became free for anyone.
    const claimant = await this.users.findOne({
      where: { id: claimantId },
    });
    if (!claimant) return this.phoneClaimView(claim);
    if (
      effectiveAccountStatus(claimant.status, claimant.statusExpiresAt) !==
      'active'
    )
      return this.phoneClaimView(claim);
    if (claimant.phone && claimant.phone !== claim.phone) {
      await this.phoneClaims.update(
        { id: claim.id, status: 'pending' },
        { status: 'cancelled', resolvedAt: new Date() },
      );
      return { ...this.phoneClaimView(claim), status: 'cancelled' };
    }
    const { owner, kind } = await this.phoneHolder(claim.phone, claimantId);
    if (kind === 'proven') {
      await this.phoneClaims.update(
        { id: claim.id, status: 'pending' },
        { status: 'cancelled', resolvedAt: new Date() },
      );
      return { ...this.phoneClaimView(claim), status: 'cancelled' };
    }
    // Claim the transition FIRST (pending -> approved, affected
    // checked): an objection racing finalisation now has exactly one
    // winner, and the loser never touches either account.
    const claimed = await this.phoneClaims.update(
      { id: claim.id, status: 'pending' },
      { status: 'approved', resolvedAt: new Date() },
    );
    if ((claimed.affected ?? 0) !== 1) return this.phoneClaimView(claim);
    const phoneClaims = this.phoneClaims;
    const rollback = async (detachedOwner: boolean) => {
      await phoneClaims
        .update(
          { id: claim.id, status: 'approved' },
          { status: 'pending', resolvedAt: null },
        )
        .catch(() => undefined);
      if (detachedOwner && owner) {
        // Re-bind the holder only while the number is still free.
        const free = await this.users
          .findOne({ where: { phone: claim.phone } })
          .catch(() => null);
        if (!free)
          await this.users
            .update(
              { id: owner.id, phone: null as never },
              { phone: claim.phone },
            )
            .catch(() => undefined);
      }
    };
    let detachedOwner = false;
    if (owner) {
      const detached = await this.users.update(
        { id: owner.id, phone: claim.phone },
        { phone: null },
      );
      if ((detached.affected ?? 0) !== 1) {
        await rollback(false);
        return this.phoneClaimView(claim);
      }
      detachedOwner = true;
    }
    if (claimant.phone !== claim.phone) {
      const bound = await this.users.update(
        { id: claimantId, phone: null as never },
        { phone: claim.phone },
      );
      if ((bound.affected ?? 0) !== 1) {
        // Claimant gained another number meanwhile: put everything
        // back and cancel rather than overwrite his number.
        const now = await this.users
          .findOne({ where: { id: claimantId } })
          .catch(() => null);
        await rollback(detachedOwner);
        if (now?.phone && now.phone !== claim.phone) {
          await this.phoneClaims
            .update(
              { id: claim.id, status: 'pending' },
              { status: 'cancelled', resolvedAt: new Date() },
            )
            .catch(() => undefined);
          return { ...this.phoneClaimView(claim), status: 'cancelled' };
        }
        return this.phoneClaimView(claim);
      }
    }
    if (owner) {
      await this.notifySecurity(
        owner.id,
        'اتنقل رقم الموبايل من حسابك',
        'فترة الاعتراض على طلب نقل رقم موبايلك خلصت من غير اعتراض، فالرقم اتنقل للحساب الطالب. لو ده غلط، تواصل مع الإدارة فورًا.',
      );
    }
    await this.notifySecurity(
      claimantId,
      'رقم الموبايل بقى مربوط بحسابك',
      'فترة الاعتراض خلصت ورقم الموبايل اللي طلبته بقى مربوط بحسابك.',
    );
    await this.recordAuthAudit('user.phone_claim_approved', claimantId, {
      outcome: 'succeeded',
      claimId: claim.id,
    });
    return { ...this.phoneClaimView(claim), status: 'approved' };
  }

  /** Scheduler sweep: finalise every claim past its deadline. */
  async finalizeExpiredPhoneClaims(
    now = new Date(),
  ): Promise<{ finalized: number }> {
    if (!this.phoneClaims) return { finalized: 0 };
    const due = await this.phoneClaims
      .find({
        where: { status: 'pending', objectionDeadline: LessThan(now) },
        order: { objectionDeadline: 'ASC' },
        take: 500,
      })
      .catch(() => [] as PhoneClaim[]);
    let finalized = 0;
    for (const c of due) {
      const r = await this.finalizePhoneClaim(c.claimantId).catch(() => null);
      if (r?.status === 'approved') finalized++;
    }
    return { finalized };
  }

  /** Claim state for GET /auth/me (outgoing = mine, incoming =
   *  against my number, so the UI can offer object/finalise). */
  async phoneClaimState(userId: string) {
    if (!this.phoneClaims)
      return { phoneClaim: null, incomingPhoneClaim: null };
    const [outgoing, incoming] = await Promise.all([
      this.phoneClaims
        .findOne({
          where: { claimantId: userId, status: 'pending' },
          order: { createdAt: 'DESC' },
        })
        .catch(() => null),
      this.phoneClaims
        .findOne({
          where: { holderId: userId, status: 'pending' },
          order: { createdAt: 'DESC' },
        })
        .catch(() => null),
    ]);
    return {
      phoneClaim: outgoing ? this.phoneClaimView(outgoing) : null,
      incomingPhoneClaim: incoming ? this.phoneClaimView(incoming) : null,
    };
  }

  /** Team L (OTP budget) + auth-extra P1-2 daily caps: at most 5
   *  codes per identifier+purpose per hour AND a hard daily cap
   *  (password_reset 5/day, activation 10/day), counted in the DB
   *  (survives restarts; the inbox cap remains as the plus/dot-alias
   *  layer). Before the daily cap a patient attacker got 25 guesses
   *  an hour = 600/day against one account and flooded the victim
   *  with 120 reset emails/day; now reset guessing is at most
   *  5 codes x 5 guesses = 25/day and at most 5 reset emails/day.
   *  Callers hold the per-identifier issue lock, so count-then-insert
   *  cannot race in-process. Each code still carries its own atomic
   *  5-guess budget (reserveOtpAttempt). */
  private async assertOtpIssueBudget(where: {
    email?: string;
    phone?: string;
    purpose: string;
  }) {
    if (typeof this.otps.count !== 'function') return;
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const n = await this.otps.count({
      where: { ...where, createdAt: MoreThan(since) } as never,
    });
    if (n >= 5) {
      throw new HttpException(
        'طلبت أكواد كتير — حاول مرة أخرى بعد ساعة',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const dailyCap = where.purpose === 'password_reset' ? 5 : 10;
    const sinceDay = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const dayCount = await this.otps.count({
      where: { ...where, createdAt: MoreThan(sinceDay) } as never,
    });
    if (dayCount >= dailyCap) {
      throw new HttpException(
        'طلبت أكواد كتير النهاردة — حاول مرة أخرى بكرة، أو تواصل مع الإدارة لو محتاج مساعدة',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /** Apply a verified code's pending credential (see pendingOf).
   *  Phone: bound only when free or held by a fully unproven
   *  squatter (detached + notified); a soft (email-verified) holder
   *  opens a PhoneClaim with objection period instead of being
   *  detached (auth-extra P1-1); a proven holder keeps his number.
   *  Auth-extra P2-6: the credential write is a CONDITIONAL update
   *  on the tokenVersion read earlier (atomic +1 in the same
   *  statement) — a central revoke landing between read and write
   *  can no longer be overwritten back to the pre-revoke version by
   *  a stale entity save. One retry with the fresh version. */
  private async applyPendingCredential(
    u: User,
    otp: OtpCode,
    proofType = 'email_verified',
  ): Promise<{ phoneClaim: ReturnType<AuthService['phoneClaimView']> | null }> {
    if (!otp.pendingPasswordHash) return { phoneClaim: null };
    let phoneClaim: ReturnType<AuthService['phoneClaimView']> | null = null;
    let bindPhone: string | null = null;
    if (otp.pendingPhone && otp.pendingPhone !== u.phone) {
      if (await this.detachUnprovenPhone(otp.pendingPhone, u.id)) {
        bindPhone = otp.pendingPhone;
      } else {
        phoneClaim = await this.openPhoneClaim(
          otp.pendingPhone,
          u.id,
          proofType,
        );
        if (phoneClaim?.status === 'approved') bindPhone = otp.pendingPhone;
      }
    }
    const fields: Record<string, unknown> = {
      passwordHash: otp.pendingPasswordHash,
      ...(otp.pendingFullName ? { fullName: otp.pendingFullName } : {}),
      ...(otp.pendingGender ? { gender: otp.pendingGender } : {}),
      ...(bindPhone ? { phone: bindPhone } : {}),
    };
    let applied = false;
    for (let attempt = 0; attempt < 2 && !applied; attempt++) {
      const expectedTv = u.tokenVersion ?? 0;
      const upd = await this.users.update(
        { id: u.id, tokenVersion: expectedTv },
        { ...fields, tokenVersion: expectedTv + 1 },
      );
      if ((upd.affected ?? 0) === 1) {
        u.tokenVersion = expectedTv + 1;
        applied = true;
      } else {
        const fresh = await this.users.findOne({
          where: { id: u.id },
          select: { id: true, tokenVersion: true },
        });
        if (!fresh) break;
        u.tokenVersion = fresh.tokenVersion ?? 0;
      }
    }
    if (!applied)
      throw new BadRequestException(
        'حصل تعارض أثناء تفعيل الحساب — حاول مرة أخرى',
      );
    u.passwordHash = otp.pendingPasswordHash;
    if (otp.pendingFullName) u.fullName = otp.pendingFullName;
    if (otp.pendingGender) u.gender = otp.pendingGender as User['gender'];
    if (bindPhone) u.phone = bindPhone;
    // A newly bound password revokes any session minted under the old
    // credential (e.g. an employee-vouched unverified account).
    await this.revokeSessions(u.id, 'credential-change');
    return { phoneClaim };
  }

  /** Password binding check at verify time (Team L pre-hijack):
   *  pending credential => password is REQUIRED and must match it;
   *  no pending => a supplied password must match the account's. */
  private async assertVerifyPassword(u: User, otp: OtpCode, password?: string) {
    if (otp.pendingPasswordHash) {
      if (
        !password ||
        !(await bcrypt.compare(password, otp.pendingPasswordHash))
      ) {
        throw new BadRequestException(
          'الرقم السري اللي عملته وقت التسجيل مش مطابق — سجّل من جديد بنفس الإيميل واعمل رقم سري جديد، وبعدين أدخل الكود اللي هيوصلك',
        );
      }
      return;
    }
    if (password && !(await bcrypt.compare(password, u.passwordHash))) {
      throw new BadRequestException(
        'الرقم السري اللي عملته وقت التسجيل مش مطابق — سجّل من جديد بنفس الإيميل واعمل رقم سري جديد، وبعدين أدخل الكود اللي هيوصلك',
      );
    }
  }

  async register(dto: RegisterDto) {
    await assertOwnerOptionEnabled(this.appConfig, 'registration_new');
    assertPasswordStrength(dto.password); // set only: min/common + 72-byte cap
    // R35 (D-69): four-part name, enforced server-side.
    if (!isFourPartName(dto.fullName)) {
      throw new BadRequestException('الاسم الكامل يجب أن يتكوّن من أربعة مقاطع');
    }
    // Second-pass live check (2026-12-12): the phone path skipped the
    // R61 name-script rule registerEmail enforces, so a script/digit
    // name was stored verbatim via POST /auth/register while the email
    // path rejected it. Mirror registerEmail exactly: every part
    // Arabic-script or Latin letters only (no digits/symbols).
    if (!isNameScriptValid(dto.fullName)) {
      throw new BadRequestException(
        'الاسم لازم يتكوّن من حروف عربي أو إنجليزي بس، من غير أرقام أو رموز',
      );
    }
    // W1 audit (2026-12-06, D2): the phone path never validated the
    // number — «12345» registered live (201) and got an activation
    // code. Same Egyptian-mobile rule as registerEmail / updateMe
    // (R61): 11 digits, 01[0125] + 8. Stored canonical (normalised).
    const phone = normalizeEgyptianPhone(dto.phone);
    if (isDemoPhone(phone))
      throw new BadRequestException(
        'رقم الموبايل ده محجوز للنظام — استخدم رقمك الحقيقي',
      );
    if (!isEgyptianMobile(phone)) {
      throw new BadRequestException(
        'رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)',
      );
    }
    // passwordHash is select:false and the re-registration path
    // below bcrypt-compares against it — a plain findOne left it
    // undefined and a same-payload retry (e.g. after a 503 shed
    // that had committed) 500'd in bcrypt.compare (2026-12-22).
    const existing = await this.findUserWithHash({ phone });
    if (existing) {
      // Team L (pre-hijack, phone mirror of registerEmail): a still-
      // unverified phone account may be re-registered; the new
      // credential rides the fresh code as pending and binds only on
      // verify-with-that-password. A verified holder keeps the 400.
      if (
        !existing.phoneVerified &&
        !existing.emailVerified &&
        existing.role === 'customer' &&
        !(await this.hasActiveEmployee(existing.id)) &&
        // Adv5 P1-3: team member / activity owner / courier record
        // vouches — his account is never re-registrable by a stranger.
        !(await this.hasPlatformRelation(existing.id))
      ) {
        // Dynamic-API audit P2-9 (2026-12-21): re-registering with
        // the SAME password (and name) planted a pending credential
        // identical to the account's, so verify then demanded the
        // password again and a client that does not resend it (the
        // first-register flow never needed it) hit a dead-end 400
        // loop. An identical credential needs no pending binding —
        // issue a plain code; a DIFFERENT password/name still rides
        // pending and must be proven at verify (pre-hijack intact).
        const sameCredential =
          dto.fullName === existing.fullName &&
          (await bcrypt.compare(dto.password, existing.passwordHash));
        const pending = sameCredential
          ? undefined
          : await this.pendingOf({
              password: dto.password,
              fullName: dto.fullName,
              phone,
              gender: dto.gender,
            });
        const code = await this.issuePhoneCode(phone, 'activation', pending);
        return {
          id: existing.id,
          fullName: dto.fullName,
          role: existing.role,
          ...code,
        };
      }
      throw new BadRequestException(
        'رقم الموبايل مسجّل بالفعل — سجّل دخولك بنفس الرقم وهتلاقي بياناتك وسجلات نشاطك زي ما هي',
      );
    }
    const u = this.users.create({
      phone,
      passwordHash: await bcrypt.hash(dto.password, 10),
      fullName: dto.fullName,
      // R35 (S7-D1): role is ALWAYS customer here — the caller cannot
      // self-select vendor/courier; grants go through Ahmed alone.
      role: 'customer',
      city: dto.city,
      gender: normalizeGender(dto.gender),
      // R35 (S11-D-01): a phone account starts UNVERIFIED, exactly like
      // the email path — no token is issued until the 6-digit phone
      // activation code is verified (POST /auth/verify-phone).
      phoneVerified: false,
    });
    // Fix round 10 — the pre-check above cannot stop a race: two
    // parallel registers for one phone both pass it, and the UNIQUE
    // index on users.phone rejects the second insert with 23505.
    // That is a 400 'already registered', never a 500.
    try {
      await this.users.save(u);
    } catch (e) {
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        throw new BadRequestException('رقم الموبايل مسجّل بالفعل');
      }
      throw e;
    }
    const code = await this.issuePhoneCode(phone, 'activation');
    return { id: u.id, fullName: u.fullName, role: u.role, ...code };
  }

  /** Unified login — an ACTIVE employee record vouches for the
   *  account at the activation gate. Owner-created employee accounts
   *  were never put through the 6-digit activation flow (the owner
   *  creates them in person and hands over the temp password), and an
   *  existing unverified account the owner later links as an employee
   *  is vouched the same way. A suspended/terminated record never
   *  vouches. Everyone else keeps the gate exactly as before. The
   *  JwtAuthGuard mirrors this (common.ts) so a vouched token is
   *  usable, not just issuable. */
  private async hasActiveEmployee(userId: string): Promise<boolean> {
    const emp = await this.employees.findOne({ where: { userId } });
    return !!emp && emp.accountStatus === 'active';
  }

  async login(dto: LoginDto, ipOrCtx?: string | RequestContext) {
    const ctx = this.normCtx(ipOrCtx);
    const ip = ctx.ip ?? undefined;
    // Fix round 2 (D10): look the phone up in the same canonical form
    // registration stores — the raw input was compared before, so a
    // pasted «0100 000 0004» or «+201000000004» 401'd with the right
    // password. The lockout key uses the canonical form too, so failures
    // for one number count together however it was typed.
    const phone = canonicalLoginPhone(dto.phone);
    const u = await this.findUserWithHash({ phone });
    const { keys, globalExhausted, base } = await this.reserveLoginBudget(
      u?.id ?? null,
      `phone:${phone}`,
      ip,
    );
    await this.loginTarpit(globalExhausted);
    // مقارنة وهمية لغير الموجود: زمن الرد ما يفضحش وجود الحساب.
    const ok = await bcrypt.compare(
      dto.password,
      u?.passwordHash ?? AuthService.DUMMY_HASH,
    );
    if (!u || !ok) {
      throw this.loginFailure(
        globalExhausted,
        'رقم الموبايل أو كلمة المرور غير صحيحة',
      );
    }
    // R35 (S11-D-01): mirror loginEmail — a phone login is rejected
    // until the account is activated (phone code, or an email
    // verification on the same account). Unified login: an ACTIVE
    // employee record vouches for the account (see hasActiveEmployee).
    // Adv5 P2-7: one activation gate on both paths — either verified
    // channel, an active employee record, or admin passes.
    if (
      !u.phoneVerified &&
      !u.emailVerified &&
      u.role !== 'admin' &&
      !(await this.hasActiveEmployee(u.id))
    ) {
      await this.releaseLoginAttempts(keys);
      throw new UnauthorizedException(
        'الحساب غير مفعّل — أدخل كود التفعيل المكوّن من 6 أرقام المرسل إلى موبايلك',
      );
    }
    if (effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active') {
      await this.releaseLoginAttempts(keys);
      throw new UnauthorizedException(accountStatusLoginMessageAr(u.status));
    }
    await this.clearLoginAttempts([...keys, base]);
    return this.authPayload(u, 'phone', { ctx });
  }

  /** R64 (D27) — بوابة كلمة المرور لإعادة تعيين المنصة: نفس مسار
   *  التحقق في تسجيل الدخول تمامًا — مقارنة bcrypt نفسها + عداد
   *  الإخفاق نفسه (5 إخفاقات في 15 دقيقة لنفس المعرّف ثم 429،
   *  process-local؛ نجاح واحد يصفّر العداد). المفتاح هو هاتف المالك
   *  `phone:<phone>` مثل login() بالضبط، فيُحسب إخفاق إعادة التعيين
   *  مع إخفاقات الدخول والعكس. لا ينشئ جلسة ولا يغيّر كلمة المرور.
   *  كلمة المرور نفسها لا تُسجَّل ولا تُعاد في أي رسالة خطأ. */
  async verifyPasswordForReset(
    adminId: string,
    password: string,
    sid?: string | null,
  ): Promise<User> {
    const u = await this.findUserWithHash({ id: adminId });
    if (!u || u.role !== 'admin')
      throw new ForbiddenException('الإجراء ده لمالك المنصة بس');
    const key = `reset:${u.id}`; // coverage-seed R7: reset proof has its OWN budget — login failures must not block a wipe proof and vice versa
    await this.reserveLoginAttempt(key);
    if (!password || !(await bcrypt.compare(password, u.passwordHash))) {
      throw new UnauthorizedException('كلمة المرور غير صحيحة');
    }
    await this.clearLoginFailures(key);
    // Tier-2 password proof in the request (auth/stepup-coverage):
    // stamp the caller's session stepped-up, so the tier-1 gates on
    // the demo-seed inner paths (vendor approval / payment details)
    // recognise this proof instead of demanding a second prompt
    // mid-reset. No sid = no stamp (never mint a stepped-up claim
    // for a session that does not exist).
    if (sid && this.sessions) {
      const now = new Date();
      await this.sessions
        .update(
          { id: sid, userId: u.id, revokedAt: IsNull() },
          {
            authTimeAt: now,
            stepUpRequired: false,
            riskReason: null,
            lastUsedAt: now,
          },
        )
        .catch(() => undefined);
    }
    return u;
  }

  // ---- email signup + activation (the app's registration form) ----
  // R35: the code is sent by REAL email only (Brevo SMTP, see
  // backend/EMAIL.md). It is NEVER returned in an API response, and
  // never shown on screen. If sending fails, the exception propagates
  // (503 via the filter) — the OTP row is already saved, so the user
  // retries with POST /auth/resend-code; register-email for an
  // UNVERIFIED address re-issues the code instead of 400ing, so a
  // retry after a failed first send works.
  //
  // R35 follow-up D9: resends are rate-limited — at most one code per
  // email per 60 s (D-67 rate-limit resend). The check lives in
  // issueEmailCode so it covers every re-issue path (resend-code AND
  // the register-email re-issue branch); a first-ever issue has no
  // prior code and is never throttled.
  private static readonly RESEND_COOLDOWN_MS = 60 * 1000;
  // R35 merge: ONE resend-cooldown gate for both call shapes —
  // issueEmailCode calls it positionally (email, purpose); the
  // phone resend path calls it with { phone } (or { email }).
  private async assertResendCooldown(
    emailOrWhere: string | { email?: string; phone?: string; purpose?: string },
    purpose = 'activation',
  ) {
    const where =
      typeof emailOrWhere === 'string'
        ? { email: emailOrWhere, purpose }
        : { ...emailOrWhere, purpose: emailOrWhere.purpose ?? purpose };
    const latest = await this.otps.findOne({
      where,
      order: { createdAt: 'DESC' },
    });
    if (!latest) return;
    // Auth-extra P1-2 escalating cooldown: repeated requests slow
    // down (1min -> 5min after 2 codes/hour -> 15min after 4), so
    // burning a victim's budget / flooding an inbox gets slower the
    // longer it continues, while a first resend stays 1 minute.
    let requiredMs = AuthService.RESEND_COOLDOWN_MS;
    if (typeof this.otps.count === 'function') {
      const hourCount = await this.otps
        .count({
          where: {
            ...where,
            createdAt: MoreThan(new Date(Date.now() - 60 * 60 * 1000)),
          } as never,
        })
        .catch(() => 0);
      if (hourCount >= 4) requiredMs = 15 * 60 * 1000;
      else if (hourCount >= 2) requiredMs = 5 * 60 * 1000;
    }
    if (Date.now() - latest.createdAt.getTime() < requiredMs) {
      throw new HttpException(
        requiredMs > AuthService.RESEND_COOLDOWN_MS
          ? 'طلبت أكواد كتير — انتظر شوية قبل طلب كود جديد'
          : 'انتظر دقيقة قبل طلب كود جديد',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  // F32 (email double-send race, audit finding A7) — serialize
  // activation-code issues per email+purpose IN THIS PROCESS. The 60 s
  // resend cooldown is a read-then-write check: two parallel resends
  // both read "last code is old", both pass, both send — the user gets
  // two different codes and only the newest verifies (live audit:
  // statuses [201, 201], 3 outbox mails for one register + one resend
  // round). Holding a per-key gate across the whole issue makes the
  // second caller re-read the cooldown AFTER the first send committed,
  // so it gets 429 instead of a second mail. Phase6 Team C: the
  // in-process gate is now backed by a pg advisory lock on the same
  // key, so the serialisation holds across replicas too (the local
  // gate still collapses same-process bursts without a DB round
  // trip each). No DataSource (unit fakes) = local gate only.
  private emailCodeLocks = new Map<string, Promise<void>>();

  private async withEmailCodeLock<T>(
    key: string,
    fn: () => Promise<(() => Promise<T>) | T>,
  ): Promise<T> {
    // Audit-api-edge M4: concurrent distinct keys were unbounded.
    // At cap, refuse new keys (429) instead of growing the map;
    // in-flight locks always complete and delete themselves.
    if (!this.emailCodeLocks.has(key) && this.emailCodeLocks.size >= 5000) {
      throw new HttpException(
        'طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const prev = this.emailCodeLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.emailCodeLocks.set(key, chained);
    await prev;
    // Cross-instance half: advisory lock held across the CLAIM
    // only (capacity P1-6 — the send runs after release; the 30s
    // lock_timeout bounds queueing behind another replica's
    // claim, then the caller gets the cooldown 429). The lock is
    // TRANSACTION-scoped inside an explicit transaction on the
    // runner: a session lock through PgBouncer transaction
    // pooling leaks onto the pooler server session and unlock
    // silently misses (proven 2026-12-22 — many leaked
    // dn-email-code locks on one server pid), and the session
    // SET lock_timeout leaked with it. An explicit transaction
    // pins the server for its whole duration in both pooling
    // modes; commit/rollback is the release.
    const ds = (
      this.users as unknown as {
        manager?: { connection?: { createQueryRunner?: unknown } };
      }
    )?.manager?.connection;
    let runner: {
      connect(): Promise<void>;
      query(sql: string, params?: unknown[]): Promise<unknown>;
      startTransaction(): Promise<void>;
      commitTransaction(): Promise<void>;
      rollbackTransaction(): Promise<void>;
      release(): Promise<void>;
    } | null = null;
    try {
      if (typeof ds?.createQueryRunner === 'function') {
        runner = (ds.createQueryRunner as () => NonNullable<typeof runner>)();
        await runner.connect();
        await runner.startTransaction();
        await runner.query("SET LOCAL lock_timeout = '30s'");
        await runner.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `dn-email-code:${key}`,
        ]);
      }
    } catch (e) {
      await runner?.rollbackTransaction?.().catch(() => undefined);
      await runner?.release().catch(() => undefined);
      release();
      if (this.emailCodeLocks.get(key) === chained)
        this.emailCodeLocks.delete(key);
      // Pool exhaustion / DB outage while taking the lock is
      // overload, not a cooldown: rethrow so the exception filter
      // answers the graceful 503 + Retry-After contract instead
      // of a header-less 429 (measured pool=2/3, 2026-12-22).
      if (isPoolCheckoutTimeout(e) || isDbUnavailable(e)) throw e;
      throw new HttpException(
        'انتظر دقيقة قبل طلب كود جديد',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    let afterRelease: (() => Promise<T>) | null = null;
    let claimedResult: T | undefined;
    let claimError: unknown;
    let claimFailed = false;
    try {
      const claimed = await fn();
      // Capacity P1-6: fn may return a send closure — the advisory
      // lock + pooled connection are released BEFORE it runs, so a
      // slow SMTP/Gmail send (up to 15-20s) no longer holds a pool
      // connection. The claim inside fn (cooldown/budget checks +
      // code row saved) is what serialisation protects; the saved
      // row makes the cooldown visible to other replicas during the
      // send, and the local per-key gate below still serialises
      // this process across the send.
      if (typeof claimed === 'function')
        afterRelease = claimed as () => Promise<T>;
      else claimedResult = claimed;
    } catch (e) {
      claimFailed = true;
      claimError = e;
    } finally {
      if (runner) {
        // Commit/rollback releases the xact lock. The transaction
        // holds nothing but the lock (claim rows commit on their
        // own connections), so a commit failure here — connection
        // died, lock already gone with it — must not lose the
        // claimed result or block the send.
        if (claimFailed) {
          await runner.rollbackTransaction().catch(() => undefined);
        } else {
          await runner.commitTransaction().catch(() => undefined);
        }
        await runner.release().catch(() => undefined);
      }
    }
    try {
      if (claimFailed) throw claimError;
      // Advisory lock + pool connection are gone by here.
      if (afterRelease) return await afterRelease();
      return claimedResult as T;
    } finally {
      release();
      if (this.emailCodeLocks.get(key) === chained)
        this.emailCodeLocks.delete(key);
    }
  }

  /** تدقيق أمني 2026-12-12 — إغراق صندوق بريد واحد بصيغ plus/dot:
   *  victim+1@ وvictim+2@ حسابات مختلفة لكن نفس الصندوق، فحدّ
   *  الدقيقة لكل عنوان ما كانش بيوقف الإغراق. المفتاح هنا الصندوق
   *  الفعلي: بلا +tag، ونقاط Gmail بتتشال وgooglemail تتطبع. */
  private canonicalInbox(email: string): string {
    const [localRaw, domainRaw = ''] = email.trim().toLowerCase().split('@');
    let local = localRaw.split('+')[0];
    let domain = domainRaw;
    if (domain === 'gmail.com' || domain === 'googlemail.com') {
      local = local.replace(/\./g, '');
      domain = 'gmail.com';
    }
    return `${local}@${domain}`;
  }
  /** Phase6 Team C: inbox flood cap on sharedLimiter() — 1 code/min
   *  (recency claim) and 5/hour (counter) per canonical inbox, one
   *  budget across replicas when SCALE_RATE_LIMIT_REDIS is on,
   *  in-process otherwise. Hourly is reserved first and released if
   *  the recency claim fails, so a refused send counts against
   *  neither budget (historical semantics). */
  private async assertInboxFloodCap(email: string) {
    const key = this.canonicalInbox(email);
    // Auth-extra P1-2: daily inbox cap across ALL purposes and
    // plus/dot aliases (10/day) on top of hourly + recency.
    const daily = await this.limiter.reserve(
      `inbox-day:${key}`,
      10,
      24 * 60 * 60 * 1000,
    );
    if (!daily) {
      throw new HttpException(
        'طلبت أكواد كتير النهاردة — حاول مرة أخرى بكرة',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const hourly = await this.limiter.reserve(
      `inbox-hour:${key}`,
      5,
      60 * 60 * 1000,
    );
    if (!hourly) {
      await this.limiter.release(`inbox-day:${key}`);
      throw new HttpException(
        'طلبت أكواد كتير — حاول مرة أخرى بعد ساعة',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // Adv5 P2-6: recency escalates exactly like the DB resend
    // cooldown (1m, then 5m once 2 codes/hour, 15m once 4) so a
    // ghost inbox and a real account throttle identically.
    const hourCount = await this.limiter
      .count(`inbox-hour:${key}`, 60 * 60 * 1000)
      .catch(() => 1);
    const recencyMs =
      hourCount >= 4
        ? 15 * 60 * 1000
        : hourCount >= 2
          ? 5 * 60 * 1000
          : AuthService.RESEND_COOLDOWN_MS;
    const recent = await this.limiter.claimOnce(
      `inbox-recent:${key}`,
      recencyMs,
    );
    if (!recent) {
      await this.limiter.release(`inbox-hour:${key}`);
      await this.limiter.release(`inbox-day:${key}`);
      throw new HttpException(
        recencyMs > AuthService.RESEND_COOLDOWN_MS
          ? 'طلبت أكواد كتير — انتظر شوية قبل طلب كود جديد'
          : 'انتظر دقيقة قبل طلب كود جديد',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
  /** Successful verification proves inbox ownership, so the 1-minute
   *  recency gate (not the 5/hour cap) is lifted for that inbox:
   *  without this, owner-deleting an account (which removes its OTP
   *  rows) still left the flood gate blocking the freed email from
   *  re-registering for a minute. An attacker flooding a victim
   *  inbox cannot verify, so the anti-flood gate is intact. */
  private async clearInboxRecencyGate(email: string) {
    const key = this.canonicalInbox(email);
    await this.limiter.clear(`inbox-recent:${key}`);
    // Proven inbox ownership also lifts the flood counters (an
    // attacker flooding a victim inbox cannot verify, so this does
    // not reopen the flood; it only unblocks the owner's own next
    // legitimate request, e.g. re-registering after deletion).
    await this.limiter.clear(`inbox-hour:${key}`);
    await this.limiter.clear(`inbox-day:${key}`);
  }

  private async issueEmailCode(
    email: string,
    purpose = 'activation',
    fullName = '',
    pending?: {
      pendingPasswordHash: string;
      pendingFullName: string;
      pendingPhone: string;
      pendingGender: string | null;
    },
    opts?: { skipInboxCap?: boolean },
  ) {
    return this.withEmailCodeLock(`${email}:${purpose}`, async () => {
      await this.assertResendCooldown(email, purpose);
      await this.assertOtpIssueBudget({ email, purpose });
      // Adv5 P2-6: resend/forgot reserve the inbox cap BEFORE the
      // enumeration pad, identically for real and ghost addresses.
      if (!opts?.skipInboxCap) await this.assertInboxFloodCap(email);
      const code = this.makeCode();
      // R51: save the new code row FIRST, then send. The old code
      // invalidated every prior code BEFORE sending — so a failed or
      // hung send left the user with no usable code at all (old code
      // dead, new code never emailed; live R50 re-check: resend ×2, no
      // email). Now a failed send deletes the unsent row, so the
      // previous code stays the latest usable one and the user can
      // retry the resend or use the old code while it is still valid.
      const row = this.otps.create({
        email,
        purpose,
        codeHash: hashOtpCode(code, purpose, email),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        ...(pending ?? {}),
      });
      await this.otps.save(row);
      // Capacity P1-6: send AFTER the advisory lock/pool connection
      // are released (see withEmailCodeLock). Cooldown (60s) >> send
      // timeout, so no newer code can be claimed mid-send on any
      // replica; prior-code invalidation after a successful send
      // therefore cannot race a newer issue.
      return async () => {
        try {
          await this.mailer.sendActivationCode(
            email,
            code,
            fullName,
            purpose === 'password_reset' ? 'password_reset' : 'activation',
          );
        } catch (e) {
          await this.otps.delete({ id: row.id });
          // Auth-extra: a transport failure is not the user's
          // request budget — release the inbox counters so the
          // retry is not throttled by a code that never arrived
          // (daily cap included).
          const inboxKey = this.canonicalInbox(email);
          await this.limiter
            .release(`inbox-hour:${inboxKey}`)
            .catch(() => undefined);
          await this.limiter
            .release(`inbox-day:${inboxKey}`)
            .catch(() => undefined);
          await this.limiter
            .clear(`inbox-recent:${inboxKey}`)
            .catch(() => undefined);
          throw e;
        }
        // R35 (D8): issuing a new code invalidates every prior UNUSED
        // code for this email+purpose — only the newest verifies.
        // Runs only after a successful send, excludes the new row.
        await this.otps.update(
          { email, purpose, usedAt: IsNull(), id: Not(row.id) },
          { usedAt: new Date() },
        );
        return { email, purpose, sent: true };
      };
    });
  }

  async registerEmail(dto: RegisterEmailDto) {
    await assertOwnerOptionEnabled(this.appConfig, 'registration_new');
    assertPasswordStrength(dto.password); // set only: min/common + 72-byte cap
    // R35 (D-69): four-part name, enforced server-side.
    if (!isFourPartName(dto.fullName)) {
      throw new BadRequestException('الاسم الكامل يجب أن يتكوّن من أربعة مقاطع');
    }
    // R61 — name script: every part Arabic-script or Latin letters
    // only (no digits/symbols); the 4-part rule above still applies.
    if (!isNameScriptValid(dto.fullName)) {
      throw new BadRequestException(
        'الاسم لازم يتكوّن من حروف عربي أو إنجليزي بس، من غير أرقام أو رموز',
      );
    }
    // R61 — phone is REQUIRED on the email path now and must be a
    // valid Egyptian mobile, unique across accounts (same 400 message
    // as the phone path on conflict). Stored canonical (normalised).
    const phone = normalizeEgyptianPhone(dto.phone);
    if (isDemoPhone(phone))
      throw new BadRequestException(
        'رقم الموبايل ده محجوز للنظام — استخدم رقمك الحقيقي',
      );
    if (!isEgyptianMobile(phone)) {
      throw new BadRequestException(
        'رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)',
      );
    }
    const email = dto.email.trim().toLowerCase();
    if (isProductionLike() && isUndeliverableEmailDomain(email)) {
      throw new BadRequestException(
        'البريد الإلكتروني غير صالح — أدخل بريدًا حقيقيًا يقدر يستقبل كود التفعيل',
      );
    }
    // Same select:false trap as register() above: the pending-
    // credential comparison needs the hash loaded explicitly.
    const existing = await this.findUserWithHash({ email });
    if (existing) {
      // Ahmed 2026-12-12: no self-delete; a returning customer logs in
      // with the same email and finds his data/activity records intact.
      // (Enumeration residual, accepted for that UX: a VERIFIED email
      // is distinguishable; an unverified one is not — same response
      // shape as a fresh registration, no reissued flag.)
      if (existing.emailVerified)
        throw new BadRequestException(
          'البريد الإلكتروني مسجّل بالفعل — سجّل دخولك بنفس الإيميل وهتلاقي بياناتك وسجلات نشاطك زي ما هي',
        );
      // Team L (HIGH pre-hijack): whoever registered this email FIRST
      // may not be its owner (attacker pre-registration with the
      // attacker's password/phone/name). The re-registration therefore
      // writes NOTHING to the account row: password/name/phone/gender
      // ride the fresh code as pending and bind only when the code is
      // verified together with that same password (verifyEmail). The
      // supplied phone must still not belong to a PROVEN holder.
      // Adv5 P1-3: an unverified registrant detaches NOBODY. A soft
      // or unproven holder keeps the number until this registrant
      // verifies his email (applyPendingCredential then detaches an
      // unproven holder / opens a claim against a soft one). Only a
      // proven holder blocks.
      if ((await this.phoneHolder(phone, existing.id)).kind === 'proven') {
        throw new BadRequestException('رقم الموبايل مسجّل بالفعل');
      }
      await this.notifyPhoneClaimAttempt(phone);
      // P2-9 (phone twin above): identical password+name+phone
      // needs no pending credential, so verify works with or
      // without resending the password.
      const sameCredential =
        dto.fullName === existing.fullName &&
        phone === existing.phone &&
        (await bcrypt.compare(dto.password, existing.passwordHash));
      const pending = sameCredential
        ? undefined
        : await this.pendingOf({
            password: dto.password,
            fullName: dto.fullName,
            phone,
            gender: dto.gender,
          });
      const code = await this.issueEmailCode(
        email,
        'activation',
        dto.fullName,
        pending,
      );
      return {
        ...code,
        id: existing.id,
        email: existing.email,
        fullName: dto.fullName,
      };
    }
    // Team L (phone squatting) + auth-extra P1-1: an unproven
    // squatter is detached (notified), a proven holder keeps the
    // conflict. A SOFT holder (email-verified, phone unverified)
    // does not block registration either: the new account is created
    // phone-less, the number rides the activation code as pending,
    // and at email verification a PhoneClaim with a 7-day objection
    // period opens (holder notified) — verifying an email never
    // detaches an email-verified holder by itself.
    // Adv5 P1-3: same rule for a fresh registration — soft AND
    // unproven holders keep the number until the registrant proves
    // his inbox; the number rides the code as pending either way.
    const heldKind = (await this.phoneHolder(phone)).kind;
    if (heldKind === 'proven') {
      throw new BadRequestException('رقم الموبايل مسجّل بالفعل');
    }
    const softHeld = heldKind === 'soft' || heldKind === 'unproven';
    if (heldKind === 'soft') await this.notifyPhoneClaimAttempt(phone);
    const u = this.users.create({
      phone: softHeld ? null : phone,
      email,
      passwordHash: await bcrypt.hash(dto.password, 10),
      fullName: dto.fullName,
      role: 'customer',
      emailVerified: false,
      gender: normalizeGender(dto.gender),
    });
    // Fix round 10 (duplicate-email race, verified live 2026-11-29):
    // the pre-check above is NOT enough — two parallel registers for
    // one fresh email both pass it. The UNIQUE index on users.email
    // (entities.ts) rejects the second insert with 23505; that maps
    // here to 400 'البريد الإلكتروني مسجّل بالفعل', never a 500, and no
    // second account row is ever created.
    // R61 — the same race exists for the phone (UNIQUE index on
    // users.phone): a 23505 is disambiguated by re-reading which
    // identity is taken, so a phone race reports 'Phone already
    // registered' instead of misreporting the email.
    try {
      await this.users.save(u);
    } catch (e) {
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        const phoneRace = await this.users.findOne({ where: { phone } });
        if (phoneRace)
          throw new BadRequestException('رقم الموبايل مسجّل بالفعل');
        throw new BadRequestException(
          'البريد الإلكتروني مسجّل بالفعل — سجّل دخولك بنفس الإيميل وهتلاقي بياناتك وسجلات نشاطك زي ما هي',
        );
      }
      throw e;
    }
    const code = await this.issueEmailCode(
      email,
      'activation',
      dto.fullName,
      softHeld
        ? await this.pendingOf({
            password: dto.password,
            fullName: dto.fullName,
            phone,
            gender: dto.gender,
          })
        : undefined,
    );
    return { ...code, id: u.id, email: u.email, fullName: u.fullName };
  }

  /** Auth-extra P2-7: resend/forgot answered identically in shape
   *  but not in TIME — a real account waited on SMTP, a ghost
   *  returned instantly. Pad both to a uniform floor and let a slow
   *  send finish in the background (its failure is logged, never
   *  surfaced as an existence oracle). Gate 429s (cooldown/budget)
   *  still surface when they happen before the floor, identically
   *  keyed for real and ghost addresses via the inbox cap. */
  private async padEnumeration<T>(work: Promise<T>): Promise<T> {
    const raw = process.env.AUTH_ENUM_PAD_MS;
    const padMs =
      raw !== undefined
        ? Math.max(0, Math.min(10_000, Number(raw) || 0))
        : process.env.NODE_ENV === 'test'
          ? 0
          : 750;
    if (padMs <= 0) return work;
    const start = Date.now();
    const waitFloor = async () => {
      const rem = padMs - (Date.now() - start);
      if (rem > 0) await new Promise((r) => setTimeout(r, rem));
    };
    // Fast completion AND fast gate-429 both wait the floor; a slow
    // send returns at the floor and finishes in the background.
    const timed = work.then(
      async (r) => {
        await waitFloor();
        return r;
      },
      async (e: unknown) => {
        await waitFloor();
        throw e;
      },
    );
    void timed.catch(() => undefined);
    return Promise.race([
      timed,
      new Promise<T>((resolve) =>
        setTimeout(() => resolve(undefined as T), padMs),
      ),
    ]);
  }

  async resendEmailCode(email: string) {
    // تدقيق أمني 2026-12-12 — تعداد البريد: الرد كان بيفرّق بين
    // «غير مسجّل» و«مفعّل بالفعل» ونجاح، فأي حد يقدر يفحص وجود أي
    // إيميل على المنصة. دلوقتي رد واحد عام دايمًا؛ الكود بيتبعت
    // فعلًا بس لو الحساب موجود ولسه مش مفعّل. حدّ الإغراق للصندوق
    // بيتنفذ على الكل بنفس الشكل (429 موحّد) فما يبقاش هو الفارق.
    const em = email.trim().toLowerCase();
    const u = await this.users.findOne({ where: { email: em } });
    // Adv5 P2-6: the observable 429 decision is made BEFORE the pad,
    // with the same inbox-keyed budget for real/ghost/verified.
    await this.assertInboxFloodCap(em);
    const work = (async () => {
      if (u && !u.emailVerified) {
        try {
          await this.issueEmailCode(
            u.email!,
            'activation',
            u.fullName,
            await this.pendingCarry({ email: em }),
            {
              skipInboxCap: true,
            },
          );
        } catch (e) {
          // Any residual DB-budget 429 is swallowed into the generic
          // response — the visible throttle already fired pre-pad.
          if ((e as { status?: number })?.status !== 429)
            console.error(
              '[auth] resend send failed (generic response kept):',
              redactLogString((e as Error).message),
            );
        }
      }
      return { email: em, purpose: 'activation', sent: true };
    })();
    const r = await this.padEnumeration(work);
    return r ?? { email: em, purpose: 'activation', sent: true };
  }

  /** CUS-014 forgot password: generic response whether or not the
   *  email is registered (enumeration-safe, same shape as
   *  resendEmailCode). The reset code rides the existing OTP table
   *  with purpose 'password_reset' — cooldown, issue budget and
   *  inbox flood cap all apply inside issueEmailCode. A mailer
   *  failure for a real account is swallowed into the same generic
   *  response so existence never leaks through a 503 either; the
   *  user can simply request again. */
  async forgotPassword(email: string) {
    const em = email.trim().toLowerCase();
    const u = await this.users.findOne({ where: { email: em } });
    // Adv5 P2-6: reset-day cap (5/day) reserved for EVERY address
    // before the pad — previously only a real active account hit
    // the DB daily cap, so the 6th request distinguished it.
    const resetKey = `reset-day:${this.canonicalInbox(em)}`;
    const resetOk = await this.limiter.reserve(
      resetKey,
      5,
      24 * 60 * 60 * 1000,
    );
    if (!resetOk) {
      throw new HttpException(
        'طلبت أكواد كتير النهاردة — حاول مرة أخرى بكرة، أو تواصل مع الإدارة لو محتاج مساعدة',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    try {
      await this.assertInboxFloodCap(em);
    } catch (e) {
      await this.limiter.release(resetKey).catch(() => undefined);
      throw e;
    }
    const work = (async () => {
      if (
        u &&
        effectiveAccountStatus(u.status, u.statusExpiresAt) === 'active'
      ) {
        try {
          await this.issueEmailCode(
            u.email!,
            'password_reset',
            u.fullName,
            undefined,
            { skipInboxCap: true },
          );
          // Auth-extra P1-2: repeated reset requests notify the
          // account holder in-app (once, at the 3rd code today).
          if (typeof this.otps.count === 'function') {
            const today = await this.otps
              .count({
                where: {
                  email: em,
                  purpose: 'password_reset',
                  createdAt: MoreThan(
                    new Date(Date.now() - 24 * 60 * 60 * 1000),
                  ),
                } as never,
              })
              .catch(() => 0);
            if (today === 3) {
              await this.notifySecurity(
                u.id,
                'طلبات متكررة لإعادة تعيين كلمة المرور',
                'اتطلب كود إعادة تعيين كلمة مرور حسابك كذا مرة النهاردة. لو ده مش أنت، تجاهل أكواد الإيميل وغيّر كلمة المرور من داخل حسابك.',
              );
            }
          }
        } catch (e) {
          // Adv5 P2-6: residual 429s and transport failures both
          // swallow into the generic response; the visible throttle
          // already fired pre-pad for every address alike. A failed
          // send is not the user's reset budget.
          if ((e as { status?: number })?.status !== 429)
            await this.limiter.release(resetKey).catch(() => undefined);
        }
      }
      return { email: em, purpose: 'password_reset', sent: true };
    })();
    const r = await this.padEnumeration(work);
    return r ?? { email: em, purpose: 'password_reset', sent: true };
  }

  /** CUS-014 reset password with the emailed code: 5-guess budget
   *  (reserveOtpAttempt), atomic single-use claim, new password
   *  hashed, mustChangePassword cleared, inbox ownership proven so
   *  emailVerified is set, and EVERY session revoked
   *  (centralRevoke bumps tokenVersion) — a reset after a theft
   *  must kill the thief's sessions too. No token is returned:
   *  the user signs in fresh with the new password. */
  async resetPassword(email: string, code: string, newPassword: string) {
    assertPasswordStrength(newPassword);
    const em = email.trim().toLowerCase();
    const otp = await this.otps.findOne({
      where: { email: em, purpose: 'password_reset' },
      order: { createdAt: 'DESC' },
    });
    if (!otp || otp.usedAt || otp.expiresAt < new Date()) {
      throw new BadRequestException(
        'كود إعادة التعيين غير صحيح أو منتهي الصلاحية — اطلب كودًا جديدًا',
      );
    }
    await this.reserveOtpAttempt(otp);
    if (!(await otpCodeMatches(code, otp.codeHash, 'password_reset', em))) {
      throw new BadRequestException('كود إعادة التعيين غير صحيح');
    }
    const u = await this.findUserWithHash({ email: em });
    if (!u)
      throw new BadRequestException(
        'كود إعادة التعيين غير صحيح أو منتهي الصلاحية — اطلب كودًا جديدًا',
      );
    // Security review 2026-12-21: a suspended/banned account must not
    // reset its way back in — refuse BEFORE claiming the code or
    // touching the password (the guard would reject the token anyway,
    // but the credential must not change under a disabled account).
    if (effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active') {
      throw new UnauthorizedException(accountStatusLoginMessageAr(u.status));
    }
    // Auth-extra P2-5: resetting to the SAME password must not clear
    // mustChangePassword / pretend a change happened. Checked before
    // claiming the code so a rejected attempt does not burn it.
    if (await bcrypt.compare(newPassword, u.passwordHash)) {
      throw new BadRequestException(
        'كلمة المرور الجديدة لازم تكون مختلفة عن الحالية',
      );
    }
    const claimed = await this.otps.update(
      { id: otp.id, usedAt: IsNull() },
      { usedAt: new Date() },
    );
    if ((claimed.affected ?? 0) !== 1) {
      throw new BadRequestException(
        'كود إعادة التعيين غير صحيح أو منتهي الصلاحية — اطلب كودًا جديدًا',
      );
    }
    await this.recordAuthAudit(
      'user.password_reset',
      u.id,
      { outcome: 'started', scope: 'all' },
      { mandatory: true, actorName: u.fullName, actorRole: u.role },
    );
    // Auth-extra P2-6: field-scoped conditional update — a stale
    // entity save could resurrect a tokenVersion a concurrent
    // central revoke had just bumped.
    const resetFields: Record<string, unknown> = {
      passwordHash: await bcrypt.hash(newPassword, 10),
      mustChangePassword: false,
    };
    if (!u.emailVerified) {
      resetFields.emailVerified = true;
      if (!u.activationMethod) resetFields.activationMethod = 'code';
    }
    const resetUpd = await this.users.update(
      { id: u.id, tokenVersion: u.tokenVersion ?? 0 },
      resetFields,
    );
    if ((resetUpd.affected ?? 0) !== 1) {
      // tokenVersion moved under us (concurrent revoke): retry once
      // against the fresh version — centralRevoke below still kills
      // every session either way.
      const fresh = await this.users.findOne({
        where: { id: u.id },
        select: { id: true, tokenVersion: true },
      });
      const retry = fresh
        ? await this.users.update(
            { id: u.id, tokenVersion: fresh.tokenVersion ?? 0 },
            resetFields,
          )
        : { affected: 0 };
      if ((retry.affected ?? 0) !== 1)
        throw new BadRequestException(
          'حصل تعارض أثناء إعادة التعيين — حاول مرة أخرى',
        );
    }
    u.passwordHash = resetFields.passwordHash as string;
    u.mustChangePassword = false;
    if (!u.emailVerified) {
      u.emailVerified = true;
      if (!u.activationMethod) u.activationMethod = 'code';
    }
    await this.clearInboxRecencyGate(em);
    await this.centralRevoke(u.id, 'password-reset');
    await this.recordAuthAudit(
      'user.password_reset',
      u.id,
      { outcome: 'succeeded', scope: 'all' },
      { actorName: u.fullName, actorRole: u.role },
    );
    return { reset: true };
  }

  async verifyEmail(
    email: string,
    code: string,
    password?: string,
    ctx?: RequestContext,
  ) {
    const em = email.trim().toLowerCase();
    const otp = await this.otps.findOne({
      where: { email: em, purpose: 'activation' },
      order: { createdAt: 'DESC' },
    });
    if (!otp || otp.usedAt || otp.expiresAt < new Date()) {
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    }
    // R35 (D-67): 5 wrong guesses kill the code — request a new one.
    // The attempt is reserved atomically BEFORE any comparison, and a
    // password-binding mismatch counts against the same budget.
    await this.reserveOtpAttempt(otp);
    if (!(await otpCodeMatches(code, otp.codeHash, 'activation', em))) {
      throw new BadRequestException('كود التفعيل غير صحيح');
    }
    const u = await this.findUserWithHash({ email: em });
    if (!u)
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    // Team L (pre-hijack): bind credential to code holder BEFORE the
    // code is claimed — a mismatch activates nothing.
    await this.assertVerifyPassword(u, otp, password);
    // Security review 2026-12-21: never activate / mint a token for a
    // suspended/banned account; refuse before claiming the code.
    if (effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active') {
      throw new UnauthorizedException(accountStatusLoginMessageAr(u.status));
    }
    // R35 (D8): claim the code ATOMICALLY — two parallel verifies for
    // the same code: only the first UPDATE (usedAt IS NULL) wins.
    const claimed = await this.otps.update(
      { id: otp.id, usedAt: IsNull() },
      { usedAt: new Date() },
    );
    if ((claimed.affected ?? 0) !== 1) {
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    }
    const { phoneClaim } = await this.applyPendingCredential(
      u,
      otp,
      'email_verified',
    );
    const verifyFields: Record<string, unknown> = { emailVerified: true };
    // Role-audit fix round (F27): the code flow is what activated this
    // account — first activation wins, never overwrite a method already
    // recorded (e.g. an earlier owner vouch).
    if (!u.activationMethod) verifyFields.activationMethod = 'code';
    await this.users.update({ id: u.id }, verifyFields);
    u.emailVerified = true;
    if (!u.activationMethod) u.activationMethod = 'code';
    await this.clearInboxRecencyGate(em);
    const payload = await this.authPayload(u, 'verify-email', { ctx });
    return phoneClaim
      ? {
          ...payload,
          phoneClaimPending: phoneClaim.status === 'pending',
          phoneClaim,
        }
      : payload;
  }

  async loginEmail(dto: LoginEmailDto, ipOrCtx?: string | RequestContext) {
    const ctx = this.normCtx(ipOrCtx);
    const ip = ctx.ip ?? undefined;
    const ident = dto.email.trim().toLowerCase();
    // Security finish-line (2026-12-07): the 'admin' alias used to
    // resolve to the owner account AFTER the lockout key was computed,
    // so 'admin' and the owner's real email had separate 5-failure
    // budgets for the same account. Resolve the alias first: one
    // account, one budget.
    const email = ident === 'admin' ? 'ahmed99220022@gmail.com' : ident;
    // Username alias (Ahmed 2026-11-27): `admin` logs in as the owner
    // account (email ahmed99220022@gmail.com). R35 (D-69): the alias
    // resolves ONLY that account — never an arbitrary admin-role user.
    const u = await this.findUserWithHash({ email });
    const { keys, globalExhausted, base } = await this.reserveLoginBudget(
      u?.id ?? null,
      `email:${email}`,
      ip,
    );
    await this.loginTarpit(globalExhausted);
    const ok = await bcrypt.compare(
      dto.password,
      u?.passwordHash ?? AuthService.DUMMY_HASH,
    );
    if (!u || !ok) {
      throw this.loginFailure(
        globalExhausted,
        'البريد الإلكتروني أو كلمة المرور غير صحيحة',
      );
    }
    // Unified login: an ACTIVE employee record vouches for the account
    // (see hasActiveEmployee) — an employee created with an email
    // never went through email activation either. Everyone else keeps
    // the gate exactly as before.
    // Adv5 P2-7: same gate as the phone path (phone-verified-only and
    // admin accounts are not locked out of the email path).
    if (
      !u.emailVerified &&
      !u.phoneVerified &&
      u.role !== 'admin' &&
      !(await this.hasActiveEmployee(u.id))
    ) {
      await this.releaseLoginAttempts(keys);
      throw new UnauthorizedException(
        'الحساب غير مفعّل — أدخل كود التفعيل المكوّن من 6 أرقام المرسل إلى بريدك الإلكتروني',
      );
    }
    if (effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active') {
      await this.releaseLoginAttempts(keys);
      throw new UnauthorizedException(accountStatusLoginMessageAr(u.status));
    }
    await this.clearLoginAttempts([...keys, base]);
    return this.authPayload(u, 'email', { ctx });
  }

  /** Self password change. Accepts the current password — which may be a
   *  temporary one (employee temp password / admin reset) — and clears the
   *  forced-change flag. */
  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    sid?: string | null,
    ctx?: RequestContext,
  ) {
    assertPasswordStrength(dto.newPassword); // set only — currentPassword not strength-checked
    // Security finish-line (2026-12-07): the current-password guess
    // here had NO attempt limit — with a stolen token for a
    // mustChangePassword account, the old 4-digit temp password could
    // be brute-forced through this path (the /auth flood guard
    // deliberately excludes it as a token-gated endpoint). Same
    // 5-in-15-minutes budget as login, keyed by user id, cleared on
    // success. Team14 r1 (security): a password change MUST revoke
    // every other session — a stolen token stayed valid after the
    // owner changed his password. Bump tokenVersion (kills all old
    // tokens, like logout / admin reset) and return a FRESH token so
    // this session continues without a forced re-login; the frontend
    // submitChangePass stores res.token when present.
    const key = `changepw:${userId}`;
    await this.reserveLoginAttempt(key);
    const u = await this.findUserWithHash({ id: userId });
    if (!u) {
      await this.releaseLoginAttempt(key);
      throw new UnauthorizedException('المستخدم غير موجود');
    }
    if (!(await bcrypt.compare(dto.currentPassword, u.passwordHash))) {
      await this.recordAuthAudit(
        'user.password_changed',
        userId,
        { outcome: 'rejected', reason: 'current-password-mismatch' },
        { actorName: u.fullName, actorRole: u.role },
      );
      throw new UnauthorizedException('كلمة المرور الحالية غير صحيحة');
    }
    // Auth-extra P2-5: "changing" to the same password must not
    // clear mustChangePassword — a temp password the issuer knows
    // would stay valid forever behind a cleared flag.
    if (await bcrypt.compare(dto.newPassword, u.passwordHash)) {
      await this.releaseLoginAttempt(key);
      throw new BadRequestException(
        'كلمة المرور الجديدة لازم تكون مختلفة عن الحالية',
      );
    }
    // Fail-closed: mandatory audit row BEFORE the credential change.
    // If the audit store is unavailable the password does not change.
    // No password (old or new) ever enters the row.
    try {
      await this.recordAuthAudit(
        'user.password_changed',
        userId,
        { outcome: 'started', scope: 'all-other-sessions' },
        { mandatory: true, actorName: u.fullName, actorRole: u.role },
      );
    } catch (e) {
      // Correct current password, audit store down: do not burn the
      // attempt budget for an infrastructure failure.
      await this.releaseLoginAttempt(key);
      throw e;
    }
    // Auth-extra P2-6: conditional update on the read tokenVersion
    // with the +1 in the same statement — a central revoke landing
    // between read and write cannot be overwritten back.
    const expectedTv = u.tokenVersion ?? 0;
    const newHash = await bcrypt.hash(dto.newPassword, 10);
    const pwUpd = await this.users.update(
      { id: u.id, tokenVersion: expectedTv },
      {
        passwordHash: newHash,
        mustChangePassword: false,
        tokenVersion: expectedTv + 1,
      },
    );
    if ((pwUpd.affected ?? 0) !== 1) {
      await this.releaseLoginAttempt(key);
      throw new BadRequestException(
        'حصل تعارض أثناء تغيير كلمة المرور — حاول مرة أخرى',
      );
    }
    u.passwordHash = newHash;
    u.mustChangePassword = false;
    u.tokenVersion = expectedTv + 1;
    // Old-token streams die now; this session reconnects with the
    // fresh token returned below (token change re-arms dnRtConnect).
    this.closeRealtime(userId, 'password-change');
    await this.clearLoginFailures(key);
    // Continuous sessions: every OTHER device dies now; this device
    // continues with a rotated refresh token (old ones burned).
    await this.revokeSessions(userId, 'password-change', sid ?? null);
    let refreshToken: string | undefined;
    let sessionId: string | null = sid ?? null;
    let fam: string | undefined;
    let sessionClient = 'web';
    let refreshExpiresAt: Date | undefined;
    if (sid && this.sessions && this.refreshTokens) {
      const sess = await this.sessions.findOne({ where: { id: sid, userId } });
      const now = new Date();
      // Recompute the stored expiry under current policy: a legacy
      // row's stored expiry may already be past (retired idle
      // windows) and re-issuing it would zero the cookie Max-Age.
      const recomputed =
        sess && !sess.revokedAt
          ? sessionExpiry(
              u.role,
              sess.createdAt
                ? new Date(sess.createdAt).getTime()
                : now.getTime(),
              now.getTime(),
            )
          : null;
      if (sess && !sess.revokedAt && recomputed) {
        fam = sess.familyId;
        sessionClient = sess.client === 'mobile' ? 'mobile' : 'web';
        refreshExpiresAt = recomputed;
        const live = await this.refreshTokens.find({
          where: { sessionId: sid, usedAt: IsNull() },
        });
        for (const t of live)
          await this.refreshTokens.update(
            { id: t.id },
            { usedAt: now, expiresAt: now },
          ); // burned: expiry kills leeway too
        refreshToken = mintRefreshToken(sid);
        const freshRow = await this.refreshTokens.save(
          this.refreshTokens.create({
            sessionId: sid,
            familyId: sess.familyId,
            userId,
            tokenHash: hashRefreshToken(refreshToken),
            generation: Math.max(
              0,
              ...live.map((t) => (t.generation ?? 0) + 1),
            ),
            expiresAt: recomputed,
            usedAt: null,
            replacedById: null,
          }),
        );
        // Adv5 P2-4: never resurrect a session revoked meanwhile —
        // the update is conditional on it still being live.
        const sessUpd = await this.sessions.update(
          { id: sid, revokedAt: IsNull() },
          {
            authTimeAt: now,
            stepUpRequired: false,
            riskReason: null,
            lastUsedAt: now,
            expiresAt: recomputed,
            // Fix D: this device continues under the NEW version.
            tokenVersion: u.tokenVersion ?? 0,
          },
        );
        if ((sessUpd.affected ?? 0) !== 1) {
          await this.refreshTokens
            .update({ id: freshRow.id }, { usedAt: now, expiresAt: now })
            .catch(() => undefined);
          refreshToken = undefined;
          sessionId = null;
        } else {
          // Adv5 P2-4: second burn sweep — a refresh racing the
          // password change may have minted a grace token after the
          // first sweep; burn every live token except the fresh one.
          const raced = await this.refreshTokens.find({
            where: { sessionId: sid, usedAt: IsNull() },
          });
          for (const t of raced) {
            if (t.id === freshRow.id) continue;
            await this.refreshTokens.update(
              { id: t.id },
              { usedAt: now, expiresAt: now },
            );
          }
        }
      } else {
        // No live session, or a configured cap already passed:
        // password proof is present, so mint a fresh session below
        // (and revoke the capped one so it cannot linger).
        if (sess && !sess.revokedAt) {
          await this.sessions.update(
            { id: sid, revokedAt: IsNull() },
            { revokedAt: now, revokeReason: 'password-change' },
          );
        }
        sessionId = null;
      }
    }
    if (!sessionId) {
      // No live registry session (unit construction): mint one so the
      // returned access token is guard-valid in real deployments.
      const created = await this.createSession(u, ctx ?? {});
      sessionId = created.sessionId;
      fam = created.familyId;
      refreshToken = created.refreshToken;
      sessionClient = created.client;
      refreshExpiresAt = created.expiresAt;
    }
    await this.recordAuthAudit(
      'user.password_changed',
      userId,
      { outcome: 'succeeded', scope: 'all-other-sessions', sessionId },
      { actorName: u.fullName, actorRole: u.role },
    );
    return {
      changed: true,
      sessionId,
      refreshToken,
      sessionClient,
      refreshExpiresAt,
      token: await this.token(u, { sid: sessionId, fam }),
      accessExpiresIn: jwtExpiresInSeconds(),
    };
  }

  /** Logout: this device only by default (its registry session is
   *  revoked, access dies immediately, other devices stay signed
   *  in). all=true is the central revoke: every session + tokenVersion
   *  bump. No sid (legacy/unit) also central-revokes, fail-safe. */
  async logout(userId: string, sid?: string | null, all = false) {
    // Tier-1: logout-everywhere is the same central revoke as
    // sessions/revoke-all and must not bypass its step-up gate.
    // (No-sid is unreachable over HTTP — the guard requires a live
    // sid and denies impersonation logout — and stays fail-safe
    // central-revoke for internal/unit callers.)
    if (all && sid) await this.assertStepUp(userId, sid);
    if (all || !sid) {
      const revokedCount = await this.centralRevoke(
        userId,
        all ? 'logout-all' : 'logout',
      );
      // Repeat logout-all with nothing left to revoke: no duplicate
      // audit row (-1 = no session registry wired, still record).
      if (revokedCount !== 0) {
        await this.recordAuthAudit('user.logout', userId, {
          outcome: 'succeeded',
          scope: 'all',
          revokedSessions: revokedCount > 0 ? revokedCount : null,
        });
      }
      return { loggedOut: true, scope: 'all' as const };
    }
    let transitioned = !this.sessions;
    if (this.sessions) {
      const upd = await this.sessions.update(
        { id: sid, userId, revokedAt: IsNull() },
        { revokedAt: new Date(), revokeReason: 'logout' },
      );
      transitioned = (upd.affected ?? 0) === 1;
    }
    await this.stampLogoutNonces(userId, sid);
    this.closeRealtimeSession(userId, sid, 'logout');
    if (transitioned) {
      await this.recordAuthAudit('user.logout', userId, {
        outcome: 'succeeded',
        scope: 'device',
        sessionId: sid,
      });
    }
    return { loggedOut: true, scope: 'device' as const };
  }

  /** Offline-logout completion (auth/offline-logout): revoke THIS
   *  device's session authenticated by the refresh credential alone
   *  (HttpOnly cookie on web, body token on mobile) — no access
   *  token needed, because after an offline logout + reload the
   *  in-memory access token is gone and the guarded POST /auth/logout
   *  can never be retried, while the cookie would resurrect the
   *  session at the next boot refresh. Possessing the 256-bit
   *  refresh secret (hash match) is the proof; a bare session id
   *  revokes nothing. Idempotent and oracle-free: unknown / already
   *  revoked / absent credentials all return loggedOut:true with
   *  revoked:false, so the client can clear its persisted
   *  pending-logout flag. Channel binding matches refresh(): a web
   *  session's token is only honoured via cookie, mobile via body.
   *  `expectedSessionId` (the pending flag's sid) protects a newer
   *  explicit sign-in on the same browser: if the presented
   *  credential now belongs to a different session, nothing is
   *  revoked and the caller must NOT clear the (new) cookie. */
  async logoutDevice(
    presented: string | null | undefined,
    channel: 'cookie' | 'body',
    expectedSessionId?: string | null,
  ): Promise<{ loggedOut: true; revoked: boolean; superseded?: boolean }> {
    const parsed = parseRefreshToken(presented);
    if (!parsed || !presented || !this.sessions || !this.refreshTokens) {
      return { loggedOut: true, revoked: false };
    }
    if (expectedSessionId && parsed.sessionId !== expectedSessionId) {
      return { loggedOut: true, revoked: false, superseded: true };
    }
    const row = await this.refreshTokens.findOne({
      where: { tokenHash: hashRefreshToken(presented) },
    });
    if (!row || row.sessionId !== parsed.sessionId) {
      return { loggedOut: true, revoked: false };
    }
    // Auth-extra P2-4: only the LIVE generation may revoke. A
    // rotated/burned token that leaked long ago (rows are retained
    // for reuse detection) must not kill the current session.
    if (row.usedAt) return { loggedOut: true, revoked: false };
    const sess = await this.sessions.findOne({ where: { id: row.sessionId } });
    if (!sess || sess.userId !== row.userId) {
      return { loggedOut: true, revoked: false };
    }
    const sessChannel = sess.client === 'mobile' ? 'body' : 'cookie';
    if (channel !== sessChannel) return { loggedOut: true, revoked: false };
    if (sess.revokedAt) return { loggedOut: true, revoked: false };
    const now = new Date();
    const upd = await this.sessions.update(
      { id: sess.id, revokedAt: IsNull() },
      { revokedAt: now, revokeReason: 'logout' },
    );
    // Burn any live refresh generations too (guard/refresh already
    // check revokedAt; this is defence in depth, and expiry kills
    // the grace leeway for the burned rows).
    await this.refreshTokens.update(
      { sessionId: sess.id, usedAt: IsNull() },
      { usedAt: now, expiresAt: now },
    );
    if ((upd.affected ?? 0) === 1) {
      await this.stampLogoutNonces(sess.userId, sess.id);
      this.closeRealtimeSession(sess.userId, sess.id, 'logout');
      await this.recordAuthAudit('user.logout', sess.userId, {
        outcome: 'succeeded',
        scope: 'device',
        sessionId: sess.id,
        via: 'offline-device',
      });
    }
    return { loggedOut: true, revoked: (upd.affected ?? 0) === 1 };
  }

  /** Team B (offline logout) — complete a logout that happened
   *  offline. Unauthenticated by design: the nonce is the proof, and
   *  it authorises ONLY revocation. Wrong/replayed nonce is a
   *  silent {loggedOut:false} — no account-existence oracle, no
   *  error the client would retry forever. OFF-02: completion
   *  revokes exactly that session's registry row; a newer sign-in
   *  on another device neither invalidates it nor is revoked by
   *  it. Final merge: the registry row is bound to the auth
   *  session (sessionId) and completion revokes that session too. */
  async logoutPending(userId: unknown, nonce: unknown) {
    if (typeof userId !== 'string' || !UUID_RE.test(userId)) {
      return { loggedOut: false };
    }
    if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 256) {
      return { loggedOut: false };
    }
    // OFF-02 registry first: the nonce row is bound to the auth
    // session (sessionId); completion revokes that session and
    // stamps the row. No tokenVersion bump — the user's other
    // devices stay signed in, and a second device's sign-in cannot
    // invalidate this completion. Replay/wrong nonce revoke
    // nothing. The guard's sid + lo-row checks then reject the
    // copied token.
    if (this.logoutNonces) {
      let row: LogoutNonce | null = null;
      try {
        row = await this.logoutNonces.findOne({
          where: { userId, nonceHash: hashLogoutNonce(nonce) },
        });
      } catch (e) {
        // Only a proven pre-migration shape may fall through to the
        // legacy slot (which revokes ALL devices). Any other error
        // fails closed — the 500 keeps the client flag standing and
        // the retry completes per-device, instead of a transient DB
        // blip silently escalating to a tokenVersion bump.
        if (!isPreMigrationLogoutError(e)) throw e;
        row = null; /* pre-migration DB: legacy slot below */
      }
      if (row) {
        // A registry row EXISTS for this nonce: never fall through
        // to the legacy slot — the slot still holds this nonce hash
        // (latest mint), so a replay would escalate a per-device
        // logout into an all-device tokenVersion bump.
        if (row.revokedAt) return { loggedOut: false };
        // Sid-primary absorption: stamping alone would leave the
        // auth session + refresh cookie live and the next boot
        // refresh would resurrect the logged-out device. Revoke
        // exactly the bound session and burn its refresh rows
        // BEFORE claiming the nonce: if this throws, the nonce is
        // still live, the 500 keeps the client flag standing, and
        // the retry completes. Other devices stay signed in; no
        // tokenVersion bump.
        if (row.sessionId && this.sessions) {
          const now = new Date();
          await this.sessions.update(
            { id: row.sessionId, userId, revokedAt: IsNull() },
            { revokedAt: now, revokeReason: 'logout' },
          );
          try {
            await this.refreshTokens?.update(
              { sessionId: row.sessionId, usedAt: IsNull() },
              { usedAt: now, expiresAt: now },
            );
          } catch {
            /* session revokedAt already gates refresh */
          }
        }
        const res = await this.logoutNonces.update(
          { id: row.id, revokedAt: IsNull() },
          { revokedAt: new Date() },
        );
        if ((res.affected ?? 0) === 0) return { loggedOut: false };
        if (row.sessionId) {
          await this.stampLogoutNonces(userId, row.sessionId);
          this.closeRealtimeSession(userId, row.sessionId, 'logout');
        }
        await this.recordAuthAudit('user.logout', userId, {
          outcome: 'succeeded',
          scope: 'device',
          sessionId: row.sessionId ?? null,
          via: 'offline-pending',
        });
        return { loggedOut: true };
      }
      // Row absent: pre-registry token, fall through to the slot.
    }
    // Legacy fallback (pre-registry token): conditional atomic
    // update on the single users slot. Verify-and-revoke in one
    // statement — the previous findOne-verify-then-logout sequence
    // raced a concurrent sign-in and could revoke the fresh
    // session. This path still bumps tokenVersion (all devices):
    // a legacy nonce has no per-session row to stamp.
    try {
      const res = await this.users
        .createQueryBuilder()
        .update(User)
        .set({
          tokenVersion: () => '"tokenVersion" + 1',
          logoutNonceHash: null,
        })
        .where('id = :id AND "logoutNonceHash" = :h', {
          id: userId,
          h: hashLogoutNonce(nonce),
        })
        .execute();
      if ((res.affected ?? 0) > 0) {
        // Legacy claim landed (all-device semantics): the tv bump
        // kills access tokens, but auth sessions must die too or a
        // refresh would mint a fresh token at the new version and
        // resurrect the device. A slot match proves no mint landed
        // after this nonce, so no fresh session is caught.
        try {
          await this.revokeSessions(userId, 'logout-pending-legacy');
          await this.stampLogoutNonces(userId);
          this.closeRealtime(userId, 'logout');
          await this.recordAuthAudit('user.logout', userId, {
            outcome: 'succeeded',
            scope: 'all',
            via: 'offline-pending-legacy',
          });
        } catch (e) {
          console.error(
            '[logout-nonce] legacy pending revoke of sessions failed:',
            redactLogString((e as Error).message),
          );
        }
        return { loggedOut: true };
      }
      return { loggedOut: false };
    } catch (e) {
      // Same rule on the legacy slot itself: proven pre-migration
      // shape = nothing stored, silent false. Anything else is a
      // real failure the client must retry, not a false "done".
      if (isPreMigrationLogoutError(e)) return { loggedOut: false };
      throw e;
    }
  }

  async me(userId: string) {
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new UnauthorizedException('المستخدم غير موجود');
    const b = await this.sessionBinding(userId, u);
    return {
      id: u.id,
      phone: u.phone ?? null,
      email: u.email ?? null,
      fullName: u.fullName,
      role: u.role,
      status: u.status,
      gender: u.gender ?? null,
      // القيمة الفعّالة: إيقاف مدته خلصت = مسموح تاني (الواجهة
      // تخفي/تظهر على دي)، وتاريخ الانتهاء للعرض.
      canAds: userToggleAllowed(u.canAds, u.canAdsExpiresAt),
      canAdsExpiresAt: u.canAdsExpiresAt ?? null,
      emailVerified: u.emailVerified ?? false,
      // S4b — online payment locked for this customer (3 fake-receipt
      // strikes): the UI hides online methods and checkout offers
      // cash only until the owner unlocks it.
      onlinePayLocked: u.onlinePayLocked ?? false,
      onlinePayLockedAt: u.onlinePayLockedAt ?? null,
      onlinePayLockReason: u.onlinePayLockReason ?? null,
      receiptFraudStrikes: u.receiptFraudStrikes ?? 0,
      // Role-audit fix round (F27): how the account was activated
      // ('code' | 'manual' | null) — the frontend labels the account
      // from this instead of always claiming «مفعّل بكود التفعيل».
      activationMethod: u.activationMethod ?? null,
      mustChangePassword: u.mustChangePassword ?? false,
      canReview: userToggleAllowed(u.canReview, u.canReviewExpiresAt),
      canReviewExpiresAt: u.canReviewExpiresAt ?? null,
      ...(await this.phoneClaimState(userId)),
      ...b,
    };
  }

  /** R35 (F-LocalOnly, D-71): update the caller's own display name.
   *  Email is not editable here (see UpdateMeDto). Returns the same
   *  shape as me() so the frontend can re-apply the session.
   *  R61 — also the path for legacy email-only accounts to ADD their
   *  mobile (`{ phone }`, fullName optional now): same Egyptian-mobile
   *  format + uniqueness as registration, excluding the caller's own
   *  row (re-saving your own number is fine). Arabic 400s on a bad
   *  format or a number that belongs to another account. */
  async updateMe(userId: string, dto: UpdateMeDto) {
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new UnauthorizedException('المستخدم غير موجود');
    const fields: Record<string, unknown> = {};
    if (dto.fullName !== undefined) {
      u.fullName = dto.fullName.trim();
      fields.fullName = u.fullName;
    }
    if (dto.preferredLang !== undefined) {
      u.preferredLang =
        dto.preferredLang === 'en' || dto.preferredLang === 'ar'
          ? dto.preferredLang
          : null;
      fields.preferredLang = u.preferredLang;
    }
    if (dto.gender !== undefined) {
      if (!isValidGender(dto.gender)) {
        throw new BadRequestException('النوع يجب أن يكون «ذكر» أو «أنثى»');
      }
      u.gender = normalizeGender(dto.gender);
      fields.gender = u.gender;
    }
    if (dto.phone !== undefined) {
      const phone = normalizeEgyptianPhone(dto.phone);
      if (!isEgyptianMobile(phone)) {
        throw new BadRequestException(
          'رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)',
        );
      }
      // F32 api-contract (F2) — Ahmed's S2 rule (2026-12-07 18:14):
      // an EXISTING phone is never changed from here — changing the
      // email or the phone needs management approval (WhatsApp
      // 01091463109). R61 is preserved: a phone-less legacy account
      // may still ADD its phone, and re-saving the SAME number is a
      // no-op that stays allowed. (The duplicate guard that used a
      // bare `u.phone` check lived above this one and blocked the
      // legacy placeholder add — removed in Round 3: the realPhone()
      // guard below is the one that implements this rule.)
      // F32 (profile-change rule — Ahmed 2026-12-07 18:14): changing
      // the phone of an account that already HAS a real one needs
      // management approval — the customer/vendor contacts management
      // on WhatsApp 01091463109 instead of changing it here. Adding
      // a phone to a legacy account that has none (R61/R44: phone
      // NULL or the legacy placeholder) stays allowed — it is an
      // add, not a change — and re-saving the SAME number is a no-op.
      if (realPhone(u.phone) && phone !== realPhone(u.phone)) {
        throw new ForbiddenException(
          'تغيير رقم الهاتف يحتاج موافقة الإدارة — تواصل مع الإدارة على واتساب 01091463109 واطلب تغيير رقمك',
        );
      }
      // Team L (phone squatting) + auth-extra P1-1: an unproven
      // holder is detached (notified); a SOFT (email-verified)
      // holder is never detached by an activated claimant alone —
      // a PhoneClaim opens, the holder is notified, and the number
      // moves only after the 7-day objection period. Phone-verified
      // / non-customer / vouched holders still block. Runs AFTER the
      // change-forbidden check so a refused change claims nothing.
      if (await this.detachUnprovenPhone(phone, u.id)) {
        u.phone = phone;
        fields.phone = phone;
      } else if (await this.phoneSoftHeld(phone, u.id)) {
        const claim = await this.openPhoneClaim(phone, u.id, 'activated');
        if (claim?.status === 'approved') {
          u.phone = phone;
          fields.phone = phone;
        } else {
          if (Object.keys(fields).length)
            await this.users.update({ id: u.id }, fields);
          const me = await this.me(userId);
          return {
            ...me,
            phoneClaimPending: claim?.status === 'pending',
            phoneClaim: claim,
            message:
              claim?.status === 'objected'
                ? 'صاحب حساب الرقم اعترض على نقل الرقم — لو الرقم بتاعك تواصل مع الإدارة لإثبات الملكية'
                : 'الرقم مسجّل في حساب تاني موثّق بالإيميل — فتحنا طلب نقل وبلغنا صاحب الحساب، والرقم هيتنقل لحسابك بعد ٧ أيام لو ما اعترضش',
          };
        }
      } else {
        throw new BadRequestException('رقم الموبايل مسجّل بالفعل لحساب آخر');
      }
    }
    // Auth-extra P2-6: field-scoped update, never a stale entity save.
    if (Object.keys(fields).length)
      await this.users.update({ id: u.id }, fields);
    return this.me(userId);
  }

  /** Owner impersonates an employee (fix round 3, F3 — «تصرّف كموظف»).
   *  Returns a token for the EMPLOYEE's own user (his own user id, his
   *  own employee record) — so GET /notifications and every other
   *  scoped read return only that employee's data, never the owner's.
   *  The old failure was the owner token being reused client-side for
   *  the "act as employee" view, which returned all owner notifications
   *  with their approve/reject actions. The frontend "stops
   *  impersonating" by discarding this token and going back to the
   *  owner's token. Owner-only (DB role check, not the JWT claim). */
  async impersonateEmployee(
    adminId: string,
    employeeId: string,
    adminSid?: string | null,
  ) {
    // Tier-1, unconditional: omitting sid must refuse, never skip.
    await this.assertStepUp(adminId, adminSid ?? null);
    const admin = await this.users.findOne({ where: { id: adminId } });
    // Adversarial audit2 (2026-12-21): any second admin could
    // impersonate every employee — act-as is the Platform Owner
    // identity alone (DB admin + owner email), like every other
    // owner-only surface.
    if (!admin || !isPlatformOwnerRow(admin))
      throw new ForbiddenException('الدخول كموظف لمالك المنصة بس');
    // R55: a non-UUID employeeId must 404, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(employeeId))
      throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id: employeeId } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    if (e.accountStatus !== 'active')
      throw new BadRequestException(
        e.accountStatus === 'suspended'
          ? 'حساب الموظف موقوف حاليًا — فعّله الأول'
          : e.accountStatus === 'terminated'
            ? 'حساب الموظف منتهٍ — ماينفعش الدخول بصفته'
            : 'حساب الموظف غير نشط حاليًا',
      );
    const u = await this.users.findOne({ where: { id: e.userId } });
    if (!u) throw new NotFoundException('حساب الموظف غير موجود');
    // R37 (EmpRow) — the platform owner can never be impersonated as an
    // employee: sessionBinding (R36 decision 10) deliberately returns
    // employee:null for role 'admin', so impersonating an owner-linked
    // row issued a token whose GET /auth/me binding is null and the
    // frontend revalidation (w25) misread that as 'record deleted' and
    // logged «حُذف سجل الموظف من المنصة» for a row that was never
    // deleted — a row that can never be terminated or deleted either
    // (B6 pin). Refuse here, with the same 403 shape as the
    // terminate/delete guards.
    if (u.role === 'admin')
      throw new ForbiddenException('ماينفعش الدخول كمالك المنصة بصفة موظف');
    if (effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active')
      throw new BadRequestException(accountStatusLoginMessageAr(u.status));
    const payload = await this.authPayload(u, 'impersonate', {
      impersonatedBy: admin.id,
      impersonatedByName: admin.fullName,
      // Fix D: adminSid was step-up-verified above; bind the imp
      // token to that exact owner session + current tokenVersion.
      impSid: adminSid ?? null,
      impTv: admin.tokenVersion ?? 0,
    });
    return {
      ...payload,
      employeeId: e.id,
      jobTitle: e.jobTitle,
      impersonated: true,
      impersonatedBy: admin.id,
    };
  }

  /** Issue a 6-digit phone code (hashed, 10-min expiry). Shared by the
   *  login-OTP request and the R35 phone-activation flow (register).
   *  DEV ONLY: no SMS provider is connected yet — the code is returned
   *  so the flow can be tested. Production must send it by SMS and
   *  never return it. */
  private async issuePhoneCode(
    phone: string,
    purpose = 'activation',
    pending?: {
      pendingPasswordHash: string;
      pendingFullName: string;
      pendingPhone: string;
      pendingGender: string | null;
    },
  ) {
    // Team L (OTP budget/atomicity): serialize issue per phone+purpose
    // (same lock as email) so cooldown + hourly budget + invalidation
    // cannot race; a fresh code — and a fresh 5-guess budget — can no
    // longer be minted without limit.
    return this.withEmailCodeLock(`phone:${phone}:${purpose}`, async () => {
      await this.assertResendCooldown({ phone, purpose });
      await this.assertOtpIssueBudget({ phone, purpose });
      const code = this.makeCode();
      // R35 (D8): issuing a new code invalidates every prior UNUSED code
      // for this phone+purpose — only the newest code can ever verify.
      await this.otps.update(
        { phone, purpose, usedAt: IsNull() },
        { usedAt: new Date() },
      );
      await this.otps.save(
        this.otps.create({
          phone,
          purpose,
          codeHash: hashOtpCode(code, purpose, phone),
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          ...(pending ?? {}),
        }),
      );
      // DEV ONLY: no SMS provider connected yet — return the code so the flow
      // can be tested. Production must send it by SMS and never return it.
      // W1 audit (2026-12-06, D1 — BLOCKER): the code was returned
      // UNCONDITIONALLY, so live (production) POST /auth/register answered
      // 201 with the activation code in the body — anyone could register
      // ANY phone number and activate it without any SMS. The app itself
      // never uses this path (the UI registers via /auth/register-email
      // only), so gating the return on NODE_ENV breaks nothing live; the
      // code is issued + stored either way and verified the same way.
      // Final prod gate: the code is returned ONLY in explicit local
      // dev/test on a non-production-like env. Railway markers (or a
      // bare NODE_ENV-unset boot) withhold it exactly like
      // NODE_ENV=production — forgetting NODE_ENV cannot leak codes.
      if (!testAffordancesAllowed()) {
        return {
          phone,
          purpose,
          devOnly: false,
          codeSent: false,
          note: 'SMS provider not connected — activation code is not returned in production',
        };
      }
      return {
        phone,
        purpose,
        devOnly: true,
        code,
        note: 'SMS provider not connected — code returned for dev testing only',
      };
    });
  }

  // Team L: the dead login-OTP pair (POST /auth/otp/request +
  // /auth/otp/verify, purpose 'login') is REMOVED — no frontend or
  // client used it, verify minted no session, and it was pure brute-
  // force surface. Phone ACTIVATION (verify-phone/resend-phone-code)
  // is the only phone-code flow.

  /** R35 (S11-D-01) — verify the phone activation code issued at
   *  register() and activate the account. Mirrors verifyEmail, on the
   *  phone path. Returns the first real token for the account. */
  async verifyPhoneOtp(
    phoneRaw: string,
    code: string,
    password?: string,
    ctx?: RequestContext,
  ) {
    // Auth-extra P2-10: same canonical form as register/login/resend
    // (+20, spaces, Arabic-Indic digits) — the raw input used to miss
    // the stored row and reject a correct code.
    const phone = canonicalLoginPhone(phoneRaw);
    const otp = await this.otps.findOne({
      where: { phone, purpose: 'activation' },
      order: { createdAt: 'DESC' },
    });
    if (!otp || otp.usedAt || otp.expiresAt < new Date()) {
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    }
    await this.reserveOtpAttempt(otp);
    if (!(await otpCodeMatches(code, otp.codeHash, 'activation', phone))) {
      throw new BadRequestException('كود التفعيل غير صحيح');
    }
    const u = await this.findUserWithHash({ phone });
    if (!u)
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    await this.assertVerifyPassword(u, otp, password);
    if (effectiveAccountStatus(u.status, u.statusExpiresAt) !== 'active') {
      throw new UnauthorizedException(accountStatusLoginMessageAr(u.status));
    }
    // R35 (D8): claim the code ATOMICALLY (see verifyEmail).
    const claimed = await this.otps.update(
      { id: otp.id, usedAt: IsNull() },
      { usedAt: new Date() },
    );
    if ((claimed.affected ?? 0) !== 1) {
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    }
    const { phoneClaim } = await this.applyPendingCredential(
      u,
      otp,
      'phone_verified',
    );
    const verifyFields: Record<string, unknown> = { phoneVerified: true };
    // Role-audit fix round (F27): the code flow is what activated this
    // account — first activation wins, never overwrite a method already
    // recorded (e.g. an earlier owner vouch).
    if (!u.activationMethod) verifyFields.activationMethod = 'code';
    await this.users.update({ id: u.id }, verifyFields);
    u.phoneVerified = true;
    if (!u.activationMethod) u.activationMethod = 'code';
    const payload = await this.authPayload(u, 'verify-phone', { ctx });
    return phoneClaim
      ? {
          ...payload,
          phoneClaimPending: phoneClaim.status === 'pending',
          phoneClaim,
        }
      : payload;
  }

  /** R35 (S11-D-01) — re-issue the phone activation code. Without this
   *  a user who closed the page before verifying could never activate
   *  (register() is the only other issuer, and it 400s on a known
   *  phone). Mirrors resendEmailCode. */
  async resendPhoneCode(phone: string) {
    // Security review 2026-12-21 (enumeration): the response must be
    // IDENTICAL whether the number is unknown, already verified, or
    // an unactivated account — same shape, same status. Before, a
    // real unactivated number could 429 (cooldown/budget) or return
    // the dev note while an unknown number always answered the plain
    // generic body, so anyone could probe which mobiles have
    // unactivated accounts. Now: a per-number flood cap runs for
    // EVERY number (429 shape identical for all), the code is issued
    // only for a real unactivated account, cooldown/budget refusals
    // are swallowed into the same generic body, and the dev code is
    // never returned from resend (register's dev-only return is the
    // test path; production never returns codes either way).
    const normalized = normalizeEgyptianPhone(phone);
    await this.assertPhoneFloodCap(normalized);
    const u = await this.users.findOne({ where: { phone: normalized } });
    if (u && !u.phoneVerified && !u.emailVerified) {
      try {
        await this.issuePhoneCode(
          normalized,
          'activation',
          await this.pendingCarry({ phone: normalized }),
        );
      } catch (e) {
        if ((e as { status?: number })?.status !== 429) throw e;
      }
    }
    return {
      phone: normalized,
      purpose: 'activation',
      devOnly: false,
      codeSent: false,
    };
  }

  /** Phone twin of assertInboxFloodCap: same 5/hour + 1-minute
   *  recency budget, keyed by the number itself, applied whether or
   *  not an account exists so the 429 cannot enumerate accounts. */
  private async assertPhoneFloodCap(phone: string) {
    const daily = await this.limiter.reserve(
      `phone-day:${phone}`,
      10,
      24 * 60 * 60 * 1000,
    );
    if (!daily) {
      throw new HttpException(
        'طلبت أكواد كتير النهاردة — حاول مرة أخرى بكرة',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const hourly = await this.limiter.reserve(
      `phone-hour:${phone}`,
      5,
      60 * 60 * 1000,
    );
    if (!hourly) {
      await this.limiter.release(`phone-day:${phone}`);
      throw new HttpException(
        'طلبت أكواد كتير — حاول مرة أخرى بعد ساعة',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const recent = await this.limiter.claimOnce(
      `phone-recent:${phone}`,
      AuthService.RESEND_COOLDOWN_MS,
    );
    if (!recent) {
      await this.limiter.release(`phone-hour:${phone}`);
      await this.limiter.release(`phone-day:${phone}`);
      throw new HttpException(
        'انتظر دقيقة قبل طلب كود جديد',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}

@Controller('auth')
export class AuthController {
  constructor(
    private svc: AuthService,
    @InjectDataSource() private ds: DataSource,
    private mailer: MailerService,
    private push: PushService,
  ) {}

  /**
   * R35 test-only endpoint: retrieve the latest activation code the
   * file-outbox mailer recorded for an address. The E2E harness used
   * to read the code from the register response / the on-screen box;
   * both are gone now, so the harness uses this instead.
   *
   * HARD GATE: 404 unless explicit local dev/test on a
   * non-production-like env (prod-env.ts) — NODE_ENV=production,
   * any Railway marker, or a bare NODE_ENV-unset boot all 404, so
   * the live app can never expose a code. Also 404 when a real
   * mail transport is configured (lastFileCode enforces that).
   */
  @Get('_test/last-code')
  testLastCode(@Query('email') email: string) {
    if (!testAffordancesAllowed()) throw new NotFoundException();
    if (!email) throw new BadRequestException('البريد الإلكتروني إجباري');
    const em = email.trim().toLowerCase();
    const code = this.mailer.lastFileCode(em);
    if (!code)
      throw new NotFoundException('لا يوجد بريد تفعيل مسجّل لهذا العنوان');
    return { email: em, code };
  }

  /** R35 (S11-D-06) — owner notification on every new registration
   *  (standing order: owner notified of everything). Best-effort:
   *  a notification failure must never break the registration itself.
   *  Kept in the controller (not in registerEmail/register internals)
   *  so the R35 W-Email work on the code-issuing path is untouched. */
  private async notifyAdminsRegistration(fullName: string, contact: string) {
    try {
      const admins = await this.ds
        .getRepository(User)
        .find({ where: { role: 'admin', status: 'active' } });
      const notifications = this.ds.getRepository(Notification);
      for (const a of admins) {
        const _prep = prepareNotification(
          a.id,
          'registration',
          'تسجيل جديد',
          `مستخدم جديد سجّل في المنصة: «${fullName}» (${contact})`,
          { customerName: fullName },
        );
        await notifications.save(
          notifications.create({
            userId: a.id,
            type: 'registration',
            titleAr: _prep.titleAr,
            bodyAr: _prep.bodyAr,
            data: _prep.data,
          }),
        );
        // F32: the owner's registration notice also pushes to his devices.
        try {
          await this.push.sendToUser(a.id, {
            title: _prep.titleAr,
            body: _prep.bodyAr,
            url: _prep.url,
          });
        } catch {
          /* best-effort only */
        }
      }
    } catch {
      /* best effort — never block registration */
    }
  }

  @Post('register')
  async register(
    @Body(new ValidationPipe({ whitelist: true })) dto: RegisterDto,
  ) {
    const r = await this.svc.register(dto);
    await this.notifyAdminsRegistration(dto.fullName, dto.phone);
    return r;
  }

  /** Continuous-session request context: device label/fingerprint
   *  inputs + client kind. Mobile declares x-dn-client: mobile and
   *  stores the refresh token in Keychain/Keystore; web never sees it
   *  in JS (HttpOnly cookie). */
  private ctx(req: AuthReq): RequestContext {
    const h = req?.headers ?? {};
    return {
      ip: req?.ip ?? null,
      userAgent: h['user-agent'] ?? null,
      client: h['x-dn-client'] ?? 'web',
      deviceLabel: h['x-dn-device'] ?? null,
      origin: h['origin'] ?? null,
    };
  }
  /** Deliver a session payload: web gets the refresh token ONLY as
   *  an HttpOnly cookie (stripped from the body); mobile gets it in
   *  the body for platform secure storage and no cookie.
   *  Phase2 track B: the channel is the SESSION's client kind fixed
   *  at sign-in (payload.sessionClient), NEVER the request's
   *  x-dn-client header — that header is attacker/XSS-controlled and
   *  flipping it to 'mobile' used to return a web session's refresh
   *  token in the JS-readable body, defeating HttpOnly. The header
   *  only declares the kind at sign-in (password present), where it
   *  becomes the session's immutable client. */
  private deliver<T extends Record<string, unknown>>(
    payload: T,
    req: AuthReq,
    res: AuthRes,
  ): T {
    const refreshToken = payload?.refreshToken as string | undefined;
    if (!refreshToken) return payload;
    const sessionClient = payload?.sessionClient as string | undefined;
    const mobile = sessionClient
      ? sessionClient === 'mobile'
      : isMobileClient(this.ctx(req));
    if (mobile) return payload;
    const { refreshToken: _stripped, ...rest } = payload;
    void _stripped;
    try {
      const exp = payload?.refreshExpiresAt as Date | string | undefined;
      const maxAgeMs = exp
        ? Math.max(0, new Date(exp).getTime() - Date.now())
        : undefined;
      res?.setHeader?.(
        'Set-Cookie',
        refreshCookieHeaders(refreshToken, process.env, maxAgeMs),
      );
    } catch {
      /* header already sent — body token still stripped */
    }
    return rest as T;
  }
  /** CSRF gate for cookie-authenticated calls: a cross-site form
   *  cannot set x-dn-client, and Origin (when present) must be on
   *  the CORS allowlist. Bearer/mobile-body calls skip this. */
  private assertCookieRequest(req: AuthReq) {
    const h = req?.headers ?? {};
    if (!h['x-dn-client']) throw new ForbiddenException('طلب غير صالح');
    const origin = h['origin'];
    if (origin && !allowedCorsOrigins().includes(origin.replace(/\/$/, ''))) {
      throw new ForbiddenException('طلب غير صالح');
    }
  }

  @Post('login')
  async login(
    @Body(new ValidationPipe({ whitelist: true })) dto: LoginDto,
    @Req() req: AuthReq,
    @Res({ passthrough: true }) res: AuthRes,
  ) {
    return this.deliver(await this.svc.login(dto, this.ctx(req)), req, res);
  }

  @Post('verify-phone')
  async verifyPhone(
    @Body(new ValidationPipe({ whitelist: true })) dto: VerifyPhoneDto,
    @Req() req: AuthReq,
    @Res({ passthrough: true }) res: AuthRes,
  ) {
    return this.deliver(
      await this.svc.verifyPhoneOtp(
        dto.phone,
        dto.code,
        dto.password,
        this.ctx(req),
      ),
      req,
      res,
    );
  }

  @Post('resend-phone-code')
  resendPhoneCode(@Body('phone') phone: string) {
    if (!phone) throw new BadRequestException('رقم الموبايل إجباري');
    return this.svc.resendPhoneCode(phone);
  }

  @Post('register-email')
  async registerEmail(
    @Body(new ValidationPipe({ whitelist: true })) dto: RegisterEmailDto,
  ) {
    const r = await this.svc.registerEmail(dto);
    await this.notifyAdminsRegistration(dto.fullName, dto.email);
    return r;
  }

  @Post('verify-email')
  async verifyEmail(
    @Body(new ValidationPipe({ whitelist: true })) dto: VerifyEmailDto,
    @Req() req: AuthReq,
    @Res({ passthrough: true }) res: AuthRes,
  ) {
    return this.deliver(
      await this.svc.verifyEmail(
        dto.email,
        dto.code,
        dto.password,
        this.ctx(req),
      ),
      req,
      res,
    );
  }

  @Post('resend-code')
  resendCode(
    @Body(new ValidationPipe({ whitelist: true })) dto: ResendCodeDto,
  ) {
    return this.svc.resendEmailCode(dto.email);
  }

  /** CUS-014: request a password-reset code. Generic response always
   *  (no account enumeration); the code is emailed only when the
   *  account exists. */
  @Post('forgot-password')
  forgotPassword(
    @Body(new ValidationPipe({ whitelist: true })) dto: ForgotPasswordDto,
  ) {
    return this.svc.forgotPassword(dto.email);
  }

  /** CUS-014: reset with the emailed code. Revokes every session. */
  @Post('reset-password')
  resetPassword(
    @Body(new ValidationPipe({ whitelist: true })) dto: ResetPasswordDto,
  ) {
    return this.svc.resetPassword(dto.email, dto.code, dto.newPassword);
  }

  @Post('login-email')
  async loginEmail(
    @Body(new ValidationPipe({ whitelist: true })) dto: LoginEmailDto,
    @Req() req: AuthReq,
    @Res({ passthrough: true }) res: AuthRes,
  ) {
    return this.deliver(
      await this.svc.loginEmail(dto, this.ctx(req)),
      req,
      res,
    );
  }

  /** Auto-renewal: rotating refresh (cookie on web, body on mobile)
   *  mints a fresh 10-minute access token. No password, ever, while
   *  the device session lives. */
  @Post('refresh')
  async refresh(
    @Body(new ValidationPipe({ whitelist: true })) dto: RefreshDto,
    @Req() req: AuthReq,
    @Res({ passthrough: true }) res: AuthRes,
  ) {
    const cookieToken = readRefreshCookie(req?.headers?.cookie);
    const presented = dto?.refreshToken ?? cookieToken;
    if (!dto?.refreshToken && cookieToken) this.assertCookieRequest(req);
    const channel = dto?.refreshToken ? 'body' : 'cookie';
    return this.deliver(
      await this.svc.refresh(presented, this.ctx(req), channel),
      req,
      res,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post('step-up')
  stepUp(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: StepUpDto,
  ) {
    return this.svc.stepUp(u.id, u.sid ?? null, dto.password);
  }

  @UseGuards(JwtAuthGuard)
  @Get('sessions')
  sessions(@CurrentUser() u: AuthedUser) {
    return this.svc.listSessions(u.id, u.sid ?? null);
  }

  @UseGuards(JwtAuthGuard)
  @Post('sessions/revoke-all')
  async revokeAllSessions(
    @CurrentUser() u: AuthedUser,
    @Body() body: ExceptCurrentBodyDto,
  ) {
    await this.svc.assertStepUp(u.id, u.sid ?? null);
    return this.svc.revokeOwnSessions(
      u.id,
      !!body?.exceptCurrent,
      u.sid ?? null,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Delete('sessions/:id')
  revokeSession(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.revokeOwnSession(u.id, id, u.sid ?? null);
  }

  @UseGuards(JwtAuthGuard)
  @Post('change-password')
  async changePassword(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ChangePasswordDto,
    @Req() req: AuthReq,
    @Res({ passthrough: true }) res: AuthRes,
  ) {
    return this.deliver(
      await this.svc.changePassword(u.id, dto, u.sid ?? null, this.ctx(req)),
      req,
      res,
    );
  }

  /** Logout this device (default) or everywhere (all=true). Clears
   *  the refresh cookie either way. */
  @UseGuards(JwtAuthGuard)
  @Post('logout')
  async logout(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: LogoutDto,
    @Res({ passthrough: true }) res: AuthRes,
  ) {
    const r = await this.svc.logout(u.id, u.sid ?? null, !!dto?.all);
    try {
      res?.setHeader?.('Set-Cookie', clearRefreshCookie());
    } catch {
      /* ignore */
    }
    return r;
  }

  /** Complete a (possibly offline) device logout with the refresh
   *  credential alone — see AuthService.logoutDevice. No access
   *  token: it lives in memory and is gone after reload. Cookie
   *  calls get the same CSRF gate as refresh; the cookie is cleared
   *  unless the pending logout was superseded by a newer sign-in
   *  (whose cookie this now is). */
  @Post('logout-device')
  async logoutDevice(
    @Body(new ValidationPipe({ whitelist: true })) dto: LogoutDeviceDto,
    @Req() req: AuthReq,
    @Res({ passthrough: true }) res: AuthRes,
  ) {
    const cookieToken = readRefreshCookie(req?.headers?.cookie);
    const presented = dto?.refreshToken ?? cookieToken;
    if (!dto?.refreshToken && cookieToken) this.assertCookieRequest(req);
    const channel = dto?.refreshToken ? 'body' : 'cookie';
    const r = await this.svc.logoutDevice(
      presented,
      channel,
      dto?.sessionId ?? null,
    );
    if (!r.superseded) {
      try {
        res?.setHeader?.('Set-Cookie', clearRefreshCookie());
      } catch {
        /* ignore */
      }
    }
    return r;
  }

  /** Team B (offline logout): complete a pending offline logout.
   *  No guard — the bearer token was destroyed locally at logout;
   *  the per-session revocation nonce in the body is the proof
   *  (see AuthService.logoutPending). */
  @Post('logout-pending')
  logoutPending(@Body() b: LogoutPendingBodyDto) {
    return this.svc.logoutPending(b?.userId, b?.nonce);
  }

  /** Unified login: POST /auth/employee-login + GET /auth/employees
   *  (the old name-select screen) were REMOVED — employees sign in
   *  through POST /auth/login or /auth/login-email like everyone else
   *  (the app knows a name belongs to the team from the account's own
   *  employee record). Both now 404. POST /auth/impersonate (owner
   *  act-as) and POST /auth/change-password are untouched. */
  @UseGuards(JwtAuthGuard)
  @Post('impersonate')
  impersonate(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ImpersonateDto,
  ) {
    return this.svc.impersonateEmployee(u.id, dto.employeeId, u.sid ?? null);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  me(@CurrentUser() u: AuthedUser) {
    return this.svc.me(u.id);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  updateMe(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateMeDto,
  ) {
    return this.svc.updateMe(u.id, dto);
  }

  /** Auth-extra P1-1: the holder of a claimed number objects —
   *  claim dies, number stays. Guarded (holder's own session). */
  @UseGuards(JwtAuthGuard)
  @Post('phone-claim/object')
  objectPhoneClaim(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: PhoneClaimObjectDto,
  ) {
    return this.svc.objectPhoneClaim(u.id, dto?.claimId ?? null);
  }

  /** Auth-extra P1-1: claimant finalises after the objection
   *  period (also swept by the scheduler; this is the manual path
   *  the UI offers when the deadline has passed). */
  @UseGuards(JwtAuthGuard)
  @Post('phone-claim/finalize')
  async finalizePhoneClaim(@CurrentUser() u: AuthedUser) {
    const claim = await this.svc.finalizePhoneClaim(u.id);
    if (!claim) throw new BadRequestException('لا يوجد طلب نقل رقم مفتوح');
    return { ...(await this.svc.me(u.id)), phoneClaim: claim };
  }

  @UseGuards(JwtAuthGuard)
  @Get('permissions')
  async permissions(@CurrentUser() u: AuthedUser) {
    // PHASE3-PERF: independent resolutions — were sequential.
    const [eff, b] = await Promise.all([
      effectivePermissions(this.ds, u),
      this.svc.sessionBinding(u.id),
    ]);
    return {
      role: u.role,
      permissions: eff.permissions,
      ...b,
      scopeVendorId: eff.scopeVendorId,
    };
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      OtpCode,
      Employee,
      Vendor,
      Courier,
      AuditLog,
      RoleEntity,
      VendorTeamMember,
      AuthSession,
      AuthRefreshToken,
      LogoutNonce,
      AppConfig,
      // Notify-extra P2-3: Notification was missing here, so the
      // @Optional notifications repo was undefined in production
      // and notifySecurity silently wrote nothing at all.
      Notification,
      PhoneClaim,
    ]),
    MailModule,
    PushModule,
    JwtModule.registerAsync({
      global: true,
      useFactory: () => {
        // R35 (D-41): NO hard-coded JWT secret. JWT_SECRET when set;
        // local dev without it gets a random per-boot secret (tokens do
        // not survive a restart — fine for dev); any other boot without
        // JWT_SECRET fails loudly instead of signing with a published
        // literal.
        // Team L: expiry per jwtExpiresInSeconds() above (30-day
        // default; JWT_EXPIRES_IN_SECONDS=0 restores Ahmed's R59
        // no-expiry decision explicitly). tokenVersion revocation
        // (R56) is unchanged and applies on top of exp.
        const secret = process.env.JWT_SECRET?.trim();
        if (secret) {
          // A weak/placeholder secret in production is a missing
          // secret (assertProductionConfig also enforces at boot).
          if (
            isProductionLike() &&
            (secret.length < 32 || isLowEntropySecret(secret))
          ) {
            throw new Error(
              'JWT_SECRET is too short or low-entropy for production (need >= 32 random chars)',
            );
          }
          return { secret, signOptions: { expiresIn: jwtExpiresInSeconds() } };
        }
        // Random per-boot secret ONLY in explicit local dev/test;
        // production-like envs fail closed even with LOCAL_DEV=true.
        if (!isLocalDevEnv()) {
          throw new Error(
            'JWT_SECRET is not set — refusing to sign tokens with a fallback secret',
          );
        }
        console.warn(
          '[auth] JWT_SECRET not set — using a random per-boot secret (local dev only)',
        );
        return {
          secret: crypto.randomBytes(32).toString('hex'),
          signOptions: { expiresIn: jwtExpiresInSeconds() },
        };
      },
    }),
  ],
  providers: [AuthService],
  controllers: [AuthController],
  exports: [AuthService],
})
export class AuthModule {}
