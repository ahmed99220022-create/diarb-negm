// Auth module: register/login (phone + password, JWT), activation codes.
// SMS provider is NOT connected yet (see README § "Not yet connected"):
// the phone activation code is returned flagged devOnly:true ONLY in
// explicit local dev/test; in production it is withheld (issuePhoneCode).
// Team L removed the dead login-OTP pair (/auth/otp/*).
import {
  Module, Injectable, Controller, Post, Patch, Get, Body, Query, BadRequestException,
  UnauthorizedException, ForbiddenException, NotFoundException,
  UseGuards, ValidationPipe, HttpException, HttpStatus, Optional, Req,} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull, Not, LessThan, MoreThan } from 'typeorm';
import { JwtModule, JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { IsString, IsOptional, MinLength, IsEmail, IsBoolean, IsIn, MaxLength } from 'class-validator';
import { isValidGender, normalizeGender } from '../vendor-titles';
import { accountStatusLoginMessageAr } from '../account-suspension';
import { prepareNotification } from '../notification-copy';
import { User, OtpCode, Employee, Vendor, Courier, Notification, AuditLog, RoleEntity, VendorTeamMember, LogoutNonce } from '../entities';
import { PushModule, PushService } from '../push/push.module';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
/** R61 — Egyptian mobile + name-script validation, shared with
 *  commerce (see common.ts). */
import { isEgyptianMobile, normalizeEgyptianPhone, canonicalLoginPhone, isNameScriptValid, realPhone, } from '../common';
import { isUndeliverableEmailDomain } from '../email-domain';
import { effectivePermissions, isBaseRoleName } from '../rbac';
import { buildLoginAuditRow } from '../audit-format';
import type { LoginAuditMethod } from '../audit-format';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import { MailerService } from '../mail/mailer.service';
import { MailModule } from '../mail/mail.module';
import { assertPasswordByteCap, MAX_PASSWORD_BYTES } from '../input-limits';
import { pruneRateLimitMap, rateLimitMapAdmits } from '../rate-limit-window';
import { isProductionLike, isLocalDevEnv, testAffordancesAllowed } from '../prod-env';
import { makeLogoutNonce, hashLogoutNonce } from './logout-nonce';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (401 /
 *  404), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Team L (JWT no-exp) — DECISION POINT for Ahmed: R59 (2026-12-06)
 *  said a session stays open until the user taps logout (no expiry),
 *  with tokenVersion revocation (R56) as the kill switch. A leaked
 *  no-exp token is nevertheless valid forever unless the user logs
 *  out / changes password. Secure default now: 30-day expiry,
 *  env-configurable via JWT_EXPIRES_IN_SECONDS; setting it to 0 is
 *  the explicit opt-in back to Ahmed's no-expiry decision. Existing
 *  no-exp tokens stay valid until logout/password change (killing
 *  them at deploy would log everyone out — separate decision). */
export function jwtExpiresInSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.JWT_EXPIRES_IN_SECONDS?.trim();
  if (!raw) return 30 * 24 * 60 * 60;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error('JWT_EXPIRES_IN_SECONDS must be a non-negative integer (0 = no expiry, explicit opt-in)');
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
export interface SessionBinding {
  employee: {
    id: string; jobTitle: string; departmentId: string | null;
    accountStatus: string; hireDate: string | null;
  } | null;
  vendorId: string | null;
  vendorIds: string[];
  /** فكرة 1 (موظفين التاجر): الأنشطة اللي الحساب موظف نشط فيها
   *  وصلاحياته في كل نشاط — مدخل الموظف للوحة النشاط من حسابه،
   *  والواجهة تخفي ما لا صلاحية له. فاضية لغير الموظفين. */
  teamMemberships: Array<{
    id: string; vendorId: string; vendorName: string | null;
    role: string; permissions: string[];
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
  courier: { id: string; status: string; availability: string;
    lat: number | null; lng: number | null; lastLocationAt: Date | null;
    vehicleType: string | null; coverageAreas: string[]; company: string | null;
    affiliationLabel: string } | null;
}

/** R35 (D-69): four-part name — ≥4 non-empty whitespace-separated
 *  parts. Mirrors the browser rule (frontend isFourPartName, enforced
 *  in sendRegCode). The server is the authority: a name with fewer
 *  parts is rejected here, never only in the browser. */
function isFourPartName(name: string): boolean {
  return typeof name === 'string' && name.trim().split(/\s+/).filter(Boolean).length >= 4;
}

/** R35 (S7-D1): the phone path offers NO role choice — every new
 *  account is a customer; vendor/courier grants go through Ahmed
 *  alone (owner panel). A `role` key in the body is dropped by the
 *  whitelist ValidationPipe, and register() forces 'customer'. */
export class RegisterDto {
  @IsString() @MaxLength(32) phone!: string;
  @IsString() @MinLength(6) @MaxLength(MAX_PASSWORD_BYTES) password!: string;
  @IsString() @MaxLength(255) fullName!: string;
  @IsOptional() @IsString() @MaxLength(255) city?: string;
  /** Optional gender at signup (male/female) — recorded as-is, NULL
   *  when omitted. Never inferred; an invalid value is rejected. */
  @IsOptional() @IsIn(['male', 'female']) gender?: 'male' | 'female';
}
export class LoginDto {
  @IsString() @MaxLength(32) phone!: string;
  @IsString() password!: string;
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
  @IsEmail() email!: string;
  @IsString() @MinLength(6) @MaxLength(MAX_PASSWORD_BYTES) password!: string;
  @IsString() @MaxLength(32) phone!: string;
  /** Optional gender at signup — see RegisterDto. */
  @IsOptional() @IsIn(['male', 'female']) gender?: 'male' | 'female';
}
export class VerifyEmailDto {
  @IsEmail() email!: string;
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
  @IsEmail() email!: string;
}
/** Email login. The identifier may also be the username `admin`, which is
 *  an alias for the owner account (email ahmed99220022@gmail.com, role
 *  admin) — so it is validated as a plain string, not as an email address. */
export class LoginEmailDto {
  @IsString() @MaxLength(254) email!: string;
  @IsString() password!: string;
}
export class ChangePasswordDto {
  @IsString() currentPassword!: string;
  @IsString() @MinLength(6) @MaxLength(MAX_PASSWORD_BYTES) newPassword!: string;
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
}
/** Owner impersonates an employee (fix round 3, F3 — «تصرّف كموظف»). */
export class ImpersonateDto {
  @IsString() @MaxLength(128) employeeId!: string;
}

@Injectable()
export class AuthService {
  // Hash ثابت لمقارنة توقيت وهمية عند غياب الحساب (منع تعداد بالتوقيت).
  private static readonly DUMMY_HASH = bcrypt.hashSync('dn-dummy-timing-guard', 10);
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
    @Optional() @InjectRepository(VendorTeamMember) private teamMembers?: Repository<VendorTeamMember>,
    // OFF-02 registry, last + optional for the same mock reason.
    // Absent (old unit mocks) = pre-registry behaviour: mint writes
    // only the legacy users.logoutNonceHash slot.
    @Optional() @InjectRepository(LogoutNonce) private logoutNonces?: Repository<LogoutNonce>,
  ) {}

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
    const r = await this.otps.delete({ expiresAt: LessThan(cutoff) });
    return { deleted: r.affected ?? 0 };
  }

  async sessionBinding(userId: string): Promise<SessionBinding> {
    const [user, emp, mine, cour, teamRows] = await Promise.all([
      this.users.findOne({ where: { id: userId } }),
      this.employees.findOne({ where: { userId } }),
      this.vendors.find({ where: { ownerId: userId } }),
      this.couriers.findOne({ where: { userId } }),
      this.teamMembers?.find({ where: { userId, status: 'active' }, order: { createdAt: 'ASC' } }) ?? Promise.resolve([]),
    ]);
    const teamVendorIds = [...new Set(teamRows.map((r) => r.vendorId))];
    const teamVendors = teamVendorIds.length
      ? await this.vendors.find({ where: teamVendorIds.map((id) => ({ id })) })
      : [];
    const teamVendorName = new Map(teamVendors.map((v) => [v.id, v.nameAr]));
    const isOwner = user?.role === 'admin';
    // Phase1A.2: resolve the scoped-merchant-employee activity.
    let scopeVendorId: string | null = null;
    let scopeVendorName: string | null = null;
    if (!isOwner && user?.status === 'active' && user.scopeVendorId && user.customRoleId
      && !(emp && emp.accountStatus !== 'active')) {
      const roleRow = await this.roles.findOne({ where: { id: user.customRoleId } })
        ?? await this.roles.findOne({ where: { name: user.customRoleId } });
      if (roleRow && !isBaseRoleName(roleRow.name)) {
        const scopeVendor = await this.vendors.findOne({ where: { id: user.scopeVendorId } });
        if (scopeVendor) { scopeVendorId = scopeVendor.id; scopeVendorName = scopeVendor.nameAr ?? null; }
      }
    }
    const approved = mine.filter((v) => v.status === 'approved');
    const primary = approved[0] ?? mine[0] ?? null;
    return {
      employee: !isOwner && emp?.accountStatus === 'active' ? {
        id: emp.id, jobTitle: emp.jobTitle,
        departmentId: emp.departmentId ?? null,
        accountStatus: emp.accountStatus, hireDate: emp.hireDate ?? null,
      } : null,
      vendorId: primary ? primary.id : null,
      vendorIds: mine.map((v) => v.id),
      teamMemberships: isOwner ? [] : teamRows.map((r) => ({
        id: r.id, vendorId: r.vendorId,
        vendorName: teamVendorName.get(r.vendorId) ?? null,
        role: r.role, permissions: Array.isArray(r.permissions) ? r.permissions : [],
      })),
      scopeVendorId, scopeVendorName,
      courier: cour ? {
        id: cour.id, status: cour.status, availability: cour.availability,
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
        company: cour.company?.trim() ? cour.company.trim() : null,
        affiliationLabel: cour.company?.trim() ? `شركة ${cour.company.trim()}` : 'حر',
      } : null,
    };
  }

  private async token(u: User, imp?: { impersonatedBy: string }) {
    const b = await this.sessionBinding(u.id);
    // Team B (offline logout): non-impersonation tokens carry a random
    // `lo` revocation nonce; only its hash is stored. The client can
    // persist {sub, lo} at an offline logout and complete the server
    // revocation on reconnect (POST /auth/logout-pending) without
    // keeping the bearer token. Best-effort persist: a pre-migration
    // DB (column missing) must not break sign-in — pending logout
    // simply stays unavailable until the migration lands.
    let lo: string | undefined;
    if (!imp) {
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
            await this.logoutNonces.save(this.logoutNonces.create({
              userId: u.id,
              nonceHash: hashLogoutNonce(lo),
              tokenVersion: u.tokenVersion ?? 0,
              revokedAt: null,
            }));
          }
          try {
            await this.users.update({ id: u.id }, { logoutNonceHash: hashLogoutNonce(lo) });
          } catch { if (this.logoutNonces) { /* registry landed; slot is legacy-only */ } else throw new Error('legacy slot persist failed'); }
          persisted = true;
        } catch (e) {
          if (attempt === 1) {
            console.error('[logout-nonce] OFF-18 persist failed after retry, token issued without lo:', (e as Error).message);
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
    return this.jwt.sign({
      sub: u.id, phone: u.phone ?? null, role: u.role,
      // R56 (NEW-3): token version — the guard rejects this token once
      // POST /auth/logout bumps the user's live version.
      tv: u.tokenVersion ?? 0,
      ...(lo ? { lo } : {}),
      employeeId: b.employee?.id ?? null, vendorId: b.vendorId,
      ...(imp ? { imp: true, impBy: imp.impersonatedBy } : {}),
    }, imp ? { expiresIn: 30 * 60 }
      : (jwtExpiresInSeconds() > 0 ? { expiresIn: jwtExpiresInSeconds() } : {}));
  }
  private async authPayload(
    u: User,
    method: LoginAuditMethod = 'phone',
    extra: { impersonatedBy?: string; impersonatedByName?: string } = {},
  ) {
    const b = await this.sessionBinding(u.id);
    // F12a — كل إصدار توكن ناجح هو دخول ناجح يُسجَّل في سجل
    // التدقيق (user.login) بالاسم والدور والوقت. كل مسارات الدخول
    // تمر من هنا (هاتف/إيميل/تفعيل برمز/انتحال)، فلا مسار يفلت.
    await this.logLogin(u, b, method, extra);
    return {
      id: u.id, phone: u.phone ?? null, email: u.email ?? null,
      fullName: u.fullName, role: u.role,
      token: await this.token(u, extra.impersonatedBy ? { impersonatedBy: extra.impersonatedBy } : undefined),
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
    u: User, b: SessionBinding, method: LoginAuditMethod,
    extra: { impersonatedBy?: string; impersonatedByName?: string } = {},
  ): Promise<void> {
    try {
      let customRoleName: string | null = null;
      if (u.customRoleId) {
        // نفس التسامح في rbac: قد يحمل الصف اسم الدور لا UUID.
        const r = await this.roles.findOne({ where: { id: u.customRoleId } })
          ?? await this.roles.findOne({ where: { name: u.customRoleId } });
        customRoleName = r?.name ?? null;
      }
      await this.audit.save(this.audit.create(buildLoginAuditRow({
        userId: u.id, fullName: u.fullName, role: u.role,
        customRoleName, jobTitle: b.employee?.jobTitle ?? null,
        method,
        impersonatedBy: extra.impersonatedBy ?? null,
        impersonatedByName: extra.impersonatedByName ?? null,
      })));
    } catch (e) {
      console.error('[audit-login] failed:', (e as Error).message);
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
   *  (429). Process-local (single-instance backend); a successful login
   *  clears the count. OTP codes carry their own persistent counter on
   *  the OtpCode row (see assertOtpAttempts) — that one survives
   *  restarts. */
  private loginFailures = new Map<string, { count: number; firstAt: number }>();
  private static readonly LOGIN_MAX_ATTEMPTS = 5;
  private static readonly LOGIN_WINDOW_MS = 15 * 60 * 1000;
  /** R3-D123: حجز خانة المحاولة ذرّيًا قبل أي await. كان الفحص
   *  (check) ثم التسجيل بعد bcrypt (record) — 10 كلمات خاطئة
   *  متزامنة مرّت كلها من الفحص قبل أن يُسجَّل أي إخفاق، فكلها
   *  401 بلا 429 أثناء الدفعة. الآن العدّ يزيد متزامنًا (JS أحادي
   *  الخيط: لا await بين الفحص والزيادة) لحظة بدء المحاولة:
   *  أول 5 محاولات في النافذة تُفحص كلماتها، والسادسة فأكثر 429
   *  فورًا حتى وهي متزامنة. الدلالة التسلسلية كما هي بالضبط:
   *  5 إخفاقات ثم 429، ونجاح واحد يصفّر العداد. محاولة بكلمة
   *  صحيحة لكنها محجوبة لسبب آخر (حساب غير مفعّل/موقوف) تُحرَّر
   *  خاناتها بـreleaseLoginAttempt فلا تُحسب إخفاقًا كما قبل. */
  private reserveLoginAttempt(key: string, limit = AuthService.LOGIN_MAX_ATTEMPTS) {
    const now = Date.now();
    // Audit-arch: bound the map (rotating identifiers leaked memory).
    const expiredRec = (rec: { firstAt: number }) =>
      now - rec.firstAt >= AuthService.LOGIN_WINDOW_MS;
    pruneRateLimitMap(this.loginFailures, expiredRec);
    // Audit-api-edge M4: rotating identifiers must not evict an
    // active lockout. A NEW identifier at cap is refused (429)
    // rather than recorded by evicting someone else's lockout;
    // the per-IP auth flood guard bounds the rotation itself.
    if (!rateLimitMapAdmits(this.loginFailures, key, expiredRec)) {
      throw new HttpException('محاولات دخول كثيرة جدًا — حاول مرة أخرى بعد 15 دقيقة', 429);
    }
    const rec = this.loginFailures.get(key);
    if (!rec || now - rec.firstAt >= AuthService.LOGIN_WINDOW_MS) {
      this.loginFailures.set(key, { count: 1, firstAt: now });
      return;
    }
    if (rec.count >= limit) {
      throw new HttpException('محاولات دخول كثيرة جدًا — حاول مرة أخرى بعد 15 دقيقة', 429);
    }
    rec.count += 1;
  }
  /** Team L (lockout DoS): the 5-failure budget used to be keyed by
   *  identifier alone, so anyone who knew a victim's email/phone
   *  could lock the victim out at will, forever, 5 guesses at a time.
   *  The tight budget is now identifier+IP (an attacker locks only
   *  his own address); a looser global identifier cap (20/15 min)
   *  still stops distributed guessing across IPs. Without an IP
   *  (internal callers) the identifier key alone applies, as before. */
  private loginAttemptKeys(identKey: string, ip?: string): Array<[string, number]> {
    const cleanIp = (ip ?? '').trim();
    if (!cleanIp) return [[identKey, AuthService.LOGIN_MAX_ATTEMPTS]];
    return [
      [`${identKey}|ip:${cleanIp}`, AuthService.LOGIN_MAX_ATTEMPTS],
      [identKey, AuthService.LOGIN_MAX_ATTEMPTS * 4],
    ];
  }
  private reserveLoginAttempts(identKey: string, ip?: string): string[] {
    const keys = this.loginAttemptKeys(identKey, ip);
    const reserved: string[] = [];
    try {
      for (const [key, limit] of keys) { this.reserveLoginAttempt(key, limit); reserved.push(key); }
    } catch (e) {
      for (const key of reserved) this.releaseLoginAttempt(key);
      throw e;
    }
    return reserved;
  }
  private releaseLoginAttempts(keys: string[]) { for (const k of keys) this.releaseLoginAttempt(k); }
  private clearLoginAttempts(keys: string[]) { for (const k of keys) this.clearLoginFailures(k); }
  /** تحرير خانة محاولة لم تكن إخفاق كلمة مرور (كلمة صحيحة وحساب
   *  غير مفعّل/موقوف، أو مستخدم غير موجود في changePassword). */
  private releaseLoginAttempt(key: string) {
    const rec = this.loginFailures.get(key);
    if (!rec) return;
    rec.count -= 1;
    if (rec.count <= 0) this.loginFailures.delete(key);
  }
  private clearLoginFailures(key: string) { this.loginFailures.delete(key); }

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
  private pendingOf(dto: { password: string; fullName: string; phone: string; gender?: string | null }) {
    return bcrypt.hash(dto.password, 10).then((pendingPasswordHash) => ({
      pendingPasswordHash,
      pendingFullName: dto.fullName,
      pendingPhone: dto.phone,
      pendingGender: normalizeGender(dto.gender as never) ?? null,
    }));
  }

  /** Team L (phone squatting): an UNPROVEN phone claim — account
   *  neither email- nor phone-verified, plain customer, no active
   *  employee vouch — never blocks anyone. Detach it so the new
   *  registrant can claim the number; the squatter keeps his account
   *  and can add a phone after verifying. A proven holder (verified
   *  either way, non-customer role, vouched employee) is NEVER
   *  detached: returns false and the caller keeps the conflict 400.
   *  Residual (no SMS provider): an attacker who verifies his OWN
   *  email while claiming a victim phone becomes a proven holder —
   *  only phone-ownership proof (SMS/WhatsApp code) closes that. */
  private async detachUnprovenPhone(phone: string, exceptUserId?: string): Promise<boolean> {
    const owner = await this.users.findOne({ where: { phone } });
    if (!owner || owner.id === exceptUserId) return true;
    if (owner.emailVerified || owner.phoneVerified || owner.role !== 'customer') return false;
    if (await this.hasActiveEmployee(owner.id)) return false;
    owner.phone = null;
    await this.users.save(owner);
    return true;
  }

  /** Team L (OTP budget): at most 5 codes per identifier+purpose per
   *  hour, counted in the DB (survives restarts; the in-memory inbox
   *  cap remains as the plus/dot-alias layer). Callers hold the
   *  per-identifier issue lock, so count-then-insert cannot race
   *  in-process. Each code still carries its own atomic 5-guess
   *  budget (reserveOtpAttempt). */
  private async assertOtpIssueBudget(where: { email?: string; phone?: string; purpose: string }) {
    if (typeof this.otps.count !== 'function') return;
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const n = await this.otps.count({ where: { ...where, createdAt: MoreThan(since) } as never });
    if (n >= 5) {
      throw new HttpException('طلبت أكواد كتير — حاول مرة أخرى بعد ساعة', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /** Apply a verified code's pending credential (see pendingOf) and
   *  return whether the password changed. Phone: applied only when
   *  free or held by an unproven squatter (detached); a proven holder
   *  keeps his number and the account keeps its existing phone. */
  private async applyPendingCredential(u: User, otp: OtpCode): Promise<void> {
    if (!otp.pendingPasswordHash) return;
    u.passwordHash = otp.pendingPasswordHash;
    if (otp.pendingFullName) u.fullName = otp.pendingFullName;
    if (otp.pendingGender) u.gender = otp.pendingGender as User['gender'];
    if (otp.pendingPhone && otp.pendingPhone !== u.phone) {
      if (await this.detachUnprovenPhone(otp.pendingPhone, u.id)) {
        u.phone = otp.pendingPhone;
      }
    }
    // A newly bound password revokes any session minted under the old
    // credential (e.g. an employee-vouched unverified account).
    u.tokenVersion = (u.tokenVersion ?? 0) + 1;
  }

  /** Password binding check at verify time (Team L pre-hijack):
   *  pending credential => password is REQUIRED and must match it;
   *  no pending => a supplied password must match the account's. */
  private async assertVerifyPassword(u: User, otp: OtpCode, password?: string) {
    if (otp.pendingPasswordHash) {
      if (!password || !(await bcrypt.compare(password, otp.pendingPasswordHash))) {
        throw new BadRequestException('الرقم السري اللي عملته وقت التسجيل مش مطابق — سجّل من جديد بنفس الإيميل واعمل رقم سري جديد، وبعدين أدخل الكود اللي هيوصلك');
      }
      return;
    }
    if (password && !(await bcrypt.compare(password, u.passwordHash))) {
      throw new BadRequestException('الرقم السري اللي عملته وقت التسجيل مش مطابق — سجّل من جديد بنفس الإيميل واعمل رقم سري جديد، وبعدين أدخل الكود اللي هيوصلك');
    }
  }

  async register(dto: RegisterDto) {
    assertPasswordByteCap(dto.password); // R4-D463: bcrypt 72-byte cap (set only)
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
      throw new BadRequestException('الاسم لازم يتكوّن من حروف عربي أو إنجليزي بس، من غير أرقام أو رموز');
    }
    // W1 audit (2026-12-06, D2): the phone path never validated the
    // number — «12345» registered live (201) and got an activation
    // code. Same Egyptian-mobile rule as registerEmail / updateMe
    // (R61): 11 digits, 01[0125] + 8. Stored canonical (normalised).
    const phone = normalizeEgyptianPhone(dto.phone);
    if (!isEgyptianMobile(phone)) {
      throw new BadRequestException('رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)');
    }
    const existing = await this.users.findOne({ where: { phone } });
    if (existing) {
      // Team L (pre-hijack, phone mirror of registerEmail): a still-
      // unverified phone account may be re-registered; the new
      // credential rides the fresh code as pending and binds only on
      // verify-with-that-password. A verified holder keeps the 400.
      if (!existing.phoneVerified && !existing.emailVerified && existing.role === 'customer'
        && !(await this.hasActiveEmployee(existing.id))) {
        const pending = await this.pendingOf({
          password: dto.password, fullName: dto.fullName, phone, gender: dto.gender,
        });
        const code = await this.issuePhoneCode(phone, 'activation', pending);
        return { id: existing.id, fullName: dto.fullName, role: existing.role, ...code };
      }
      throw new BadRequestException('رقم الموبايل مسجّل بالفعل — سجّل دخولك بنفس الرقم وهتلاقي بياناتك وسجلات نشاطك زي ما هي');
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
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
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

  async login(dto: LoginDto, ip?: string) {
    // Fix round 2 (D10): look the phone up in the same canonical form
    // registration stores — the raw input was compared before, so a
    // pasted «0100 000 0004» or «+201000000004» 401'd with the right
    // password. The lockout key uses the canonical form too, so failures
    // for one number count together however it was typed.
    const phone = canonicalLoginPhone(dto.phone);
    const keys = this.reserveLoginAttempts(`phone:${phone}`, ip);
    const u = await this.users.findOne({ where: { phone } });
    // مقارنة وهمية لغير الموجود: زمن الرد ما يفضحش وجود الحساب.
    const ok = await bcrypt.compare(dto.password, u?.passwordHash ?? AuthService.DUMMY_HASH);
    if (!u || !ok) {
      throw new UnauthorizedException('رقم الموبايل أو كلمة المرور غير صحيحة');
    }
    // R35 (S11-D-01): mirror loginEmail — a phone login is rejected
    // until the account is activated (phone code, or an email
    // verification on the same account). Unified login: an ACTIVE
    // employee record vouches for the account (see hasActiveEmployee).
    if (!u.phoneVerified && !u.emailVerified && !(await this.hasActiveEmployee(u.id))) {
      this.releaseLoginAttempts(keys);
      throw new UnauthorizedException('الحساب غير مفعّل — أدخل كود التفعيل المكوّن من 6 أرقام المرسل إلى موبايلك');
    }
    if (u.status !== 'active') { this.releaseLoginAttempts(keys); throw new UnauthorizedException(accountStatusLoginMessageAr(u.status)); }
    this.clearLoginAttempts(keys);
    return this.authPayload(u, 'phone');
  }

  /** R64 (D27) — بوابة كلمة المرور لإعادة تعيين المنصة: نفس مسار
   *  التحقق في تسجيل الدخول تمامًا — مقارنة bcrypt نفسها + عداد
   *  الإخفاق نفسه (5 إخفاقات في 15 دقيقة لنفس المعرّف ثم 429،
   *  process-local؛ نجاح واحد يصفّر العداد). المفتاح هو هاتف المالك
   *  `phone:<phone>` مثل login() بالضبط، فيُحسب إخفاق إعادة التعيين
   *  مع إخفاقات الدخول والعكس. لا ينشئ جلسة ولا يغيّر كلمة المرور.
   *  كلمة المرور نفسها لا تُسجَّل ولا تُعاد في أي رسالة خطأ. */
  async verifyPasswordForReset(adminId: string, password: string): Promise<User> {
    const u = await this.users.findOne({ where: { id: adminId } });
    if (!u || u.role !== 'admin') throw new ForbiddenException('الإجراء ده لمالك المنصة بس');
    const key = u.phone ? `phone:${u.phone}` : `id:${u.id}`;
    this.reserveLoginAttempt(key);
    if (!password || !(await bcrypt.compare(password, u.passwordHash))) {
      throw new UnauthorizedException('كلمة المرور غير صحيحة');
    }
    this.clearLoginFailures(key);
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
    const where = typeof emailOrWhere === 'string'
      ? { email: emailOrWhere, purpose }
      : { ...emailOrWhere, purpose: emailOrWhere.purpose ?? purpose };
    const latest = await this.otps.findOne({
      where, order: { createdAt: 'DESC' },
    });
    if (
      latest &&
      Date.now() - latest.createdAt.getTime() <
        AuthService.RESEND_COOLDOWN_MS
    ) {
      throw new HttpException(
        'انتظر دقيقة قبل طلب كود جديد',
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
  // so it gets 429 instead of a second mail. Single-instance backend
  // (same assumption as the process-local login lockout above); a
  // multi-replica deploy would need a DB-level lock instead.
  private emailCodeLocks = new Map<string, Promise<void>>();

  private async withEmailCodeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    // Audit-api-edge M4: concurrent distinct keys were unbounded.
    // At cap, refuse new keys (429) instead of growing the map;
    // in-flight locks always complete and delete themselves.
    if (!this.emailCodeLocks.has(key) && this.emailCodeLocks.size >= 5000) {
      throw new HttpException('طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة', HttpStatus.TOO_MANY_REQUESTS);
    }
    const prev = this.emailCodeLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const chained = prev.then(() => gate);
    this.emailCodeLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.emailCodeLocks.get(key) === chained) this.emailCodeLocks.delete(key);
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
  private inboxCodeSends = new Map<string, number[]>();
  private assertInboxFloodCap(email: string) {
    const key = this.canonicalInbox(email);
    const now = Date.now();
    // Audit-api-edge M4: rotating emails grew this map forever.
    const expiredHits = (hits: number[]) => hits.every((t) => now - t >= 60 * 60 * 1000);
    pruneRateLimitMap(this.inboxCodeSends, expiredHits);
    if (!rateLimitMapAdmits(this.inboxCodeSends, key, expiredHits)) {
      throw new HttpException('طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة', HttpStatus.TOO_MANY_REQUESTS);
    }
    const hits = (this.inboxCodeSends.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    // كود واحد في الدقيقة و5 في الساعة لنفس الصندوق مهما اختلفت الصيغة.
    if (hits.length && now - hits[hits.length - 1] < AuthService.RESEND_COOLDOWN_MS) {
      throw new HttpException('انتظر دقيقة قبل طلب كود جديد', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (hits.length >= 5) {
      throw new HttpException('طلبت أكواد كتير — حاول مرة أخرى بعد ساعة', HttpStatus.TOO_MANY_REQUESTS);
    }
    hits.push(now);
    this.inboxCodeSends.set(key, hits);
  }
  /** Successful verification proves inbox ownership, so the 1-minute
   *  recency gate (not the 5/hour cap) is lifted for that inbox:
   *  without this, owner-deleting an account (which removes its OTP
   *  rows) still left the in-memory flood map blocking the freed
   *  email from re-registering for a minute. An attacker flooding a
   *  victim inbox cannot verify, so the anti-flood gate is intact. */
  private clearInboxRecencyGate(email: string) {
    const hits = this.inboxCodeSends.get(this.canonicalInbox(email));
    if (hits?.length) hits[hits.length - 1] -= AuthService.RESEND_COOLDOWN_MS;
  }

  private async issueEmailCode(
    email: string, purpose = 'activation', fullName = '',
    pending?: { pendingPasswordHash: string; pendingFullName: string; pendingPhone: string; pendingGender: string | null },
  ) {
    return this.withEmailCodeLock(`${email}:${purpose}`, async () => {
      await this.assertResendCooldown(email, purpose);
      await this.assertOtpIssueBudget({ email, purpose });
      this.assertInboxFloodCap(email);
      const code = this.makeCode();
      // R51: save the new code row FIRST, then send. The old code
      // invalidated every prior code BEFORE sending — so a failed or
      // hung send left the user with no usable code at all (old code
      // dead, new code never emailed; live R50 re-check: resend ×2, no
      // email). Now a failed send deletes the unsent row, so the
      // previous code stays the latest usable one and the user can
      // retry the resend or use the old code while it is still valid.
      const row = this.otps.create({
        email, purpose, codeHash: await bcrypt.hash(code, 10),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        ...(pending ?? {}),
      });
      await this.otps.save(row);
      try {
        await this.mailer.sendActivationCode(email, code, fullName);
      } catch (e) {
        await this.otps.delete({ id: row.id });
        throw e;
      }
      // R35 (D8): issuing a new code invalidates every prior UNUSED code
      // for this email+purpose — only the newest code can ever verify.
      // Runs only after a successful send, and excludes the new row.
      await this.otps.update(
        { email, purpose, usedAt: IsNull(), id: Not(row.id) },
        { usedAt: new Date() },
      );
      return { email, purpose, sent: true };
    });
  }

  async registerEmail(dto: RegisterEmailDto) {
    assertPasswordByteCap(dto.password); // R4-D463: bcrypt 72-byte cap (set only)
    // R35 (D-69): four-part name, enforced server-side.
    if (!isFourPartName(dto.fullName)) {
      throw new BadRequestException('الاسم الكامل يجب أن يتكوّن من أربعة مقاطع');
    }
    // R61 — name script: every part Arabic-script or Latin letters
    // only (no digits/symbols); the 4-part rule above still applies.
    if (!isNameScriptValid(dto.fullName)) {
      throw new BadRequestException('الاسم لازم يتكوّن من حروف عربي أو إنجليزي بس، من غير أرقام أو رموز');
    }
    // R61 — phone is REQUIRED on the email path now and must be a
    // valid Egyptian mobile, unique across accounts (same 400 message
    // as the phone path on conflict). Stored canonical (normalised).
    const phone = normalizeEgyptianPhone(dto.phone);
    if (!isEgyptianMobile(phone)) {
      throw new BadRequestException('رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)');
    }
    const email = dto.email.trim().toLowerCase();
    if (isProductionLike() && isUndeliverableEmailDomain(email)) {
      throw new BadRequestException('البريد الإلكتروني غير صالح — أدخل بريدًا حقيقيًا يقدر يستقبل كود التفعيل');
    }
    const existing = await this.users.findOne({ where: { email } });
    if (existing) {
      // Ahmed 2026-12-12: no self-delete; a returning customer logs in
      // with the same email and finds his data/activity records intact.
      // (Enumeration residual, accepted for that UX: a VERIFIED email
      // is distinguishable; an unverified one is not — same response
      // shape as a fresh registration, no reissued flag.)
      if (existing.emailVerified) throw new BadRequestException('البريد الإلكتروني مسجّل بالفعل — سجّل دخولك بنفس الإيميل وهتلاقي بياناتك وسجلات نشاطك زي ما هي');
      // Team L (HIGH pre-hijack): whoever registered this email FIRST
      // may not be its owner (attacker pre-registration with the
      // attacker's password/phone/name). The re-registration therefore
      // writes NOTHING to the account row: password/name/phone/gender
      // ride the fresh code as pending and bind only when the code is
      // verified together with that same password (verifyEmail). The
      // supplied phone must still not belong to a PROVEN holder.
      if (!(await this.detachUnprovenPhone(phone, existing.id))) {
        throw new BadRequestException('رقم الموبايل مسجّل بالفعل');
      }
      const pending = await this.pendingOf({
        password: dto.password, fullName: dto.fullName, phone, gender: dto.gender,
      });
      const code = await this.issueEmailCode(email, 'activation', dto.fullName, pending);
      return { ...code, id: existing.id, email: existing.email, fullName: dto.fullName };
    }
    // Team L (phone squatting): an unproven squatter is detached, a
    // proven holder keeps the conflict.
    if (!(await this.detachUnprovenPhone(phone))) {
      throw new BadRequestException('رقم الموبايل مسجّل بالفعل');
    }
    const u = this.users.create({
      phone,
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
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
        const phoneRace = await this.users.findOne({ where: { phone } });
        if (phoneRace) throw new BadRequestException('رقم الموبايل مسجّل بالفعل');
        throw new BadRequestException('البريد الإلكتروني مسجّل بالفعل — سجّل دخولك بنفس الإيميل وهتلاقي بياناتك وسجلات نشاطك زي ما هي');
      }
      throw e;
    }
    const code = await this.issueEmailCode(email, 'activation', dto.fullName);
    return { ...code, id: u.id, email: u.email, fullName: u.fullName };
  }

  async resendEmailCode(email: string) {
    // تدقيق أمني 2026-12-12 — تعداد البريد: الرد كان بيفرّق بين
    // «غير مسجّل» و«مفعّل بالفعل» ونجاح، فأي حد يقدر يفحص وجود أي
    // إيميل على المنصة. دلوقتي رد واحد عام دايمًا؛ الكود بيتبعت
    // فعلًا بس لو الحساب موجود ولسه مش مفعّل. حدّ الإغراق للصندوق
    // بيتنفذ على الكل بنفس الشكل (429 موحّد) فما يبقاش هو الفارق.
    const em = email.trim().toLowerCase();
    const u = await this.users.findOne({ where: { email: em } });
    if (u && !u.emailVerified) {
      return this.issueEmailCode(u.email!, 'activation', u.fullName);
    }
    this.assertInboxFloodCap(em);
    return { email: em, purpose: 'activation', sent: true };
  }

  async verifyEmail(email: string, code: string, password?: string) {
    const em = email.trim().toLowerCase();
    const otp = await this.otps.findOne({
      where: { email: em, purpose: 'activation' }, order: { createdAt: 'DESC' },
    });
    if (!otp || otp.usedAt || otp.expiresAt < new Date()) {
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    }
    // R35 (D-67): 5 wrong guesses kill the code — request a new one.
    // The attempt is reserved atomically BEFORE any comparison, and a
    // password-binding mismatch counts against the same budget.
    await this.reserveOtpAttempt(otp);
    if (!(await bcrypt.compare(code, otp.codeHash))) {
      throw new BadRequestException('كود التفعيل غير صحيح');
    }
    const u = await this.users.findOne({ where: { email: em } });
    if (!u) throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    // Team L (pre-hijack): bind credential to code holder BEFORE the
    // code is claimed — a mismatch activates nothing.
    await this.assertVerifyPassword(u, otp, password);
    // R35 (D8): claim the code ATOMICALLY — two parallel verifies for
    // the same code: only the first UPDATE (usedAt IS NULL) wins.
    const claimed = await this.otps.update({ id: otp.id, usedAt: IsNull() }, { usedAt: new Date() });
    if ((claimed.affected ?? 0) !== 1) {
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    }
    await this.applyPendingCredential(u, otp);
    u.emailVerified = true;
    // Role-audit fix round (F27): the code flow is what activated this
    // account — first activation wins, never overwrite a method already
    // recorded (e.g. an earlier owner vouch).
    if (!u.activationMethod) u.activationMethod = 'code';
    await this.users.save(u);
    this.clearInboxRecencyGate(em);
    return this.authPayload(u, 'verify-email');
  }

  async loginEmail(dto: LoginEmailDto, ip?: string) {
    const ident = dto.email.trim().toLowerCase();
    // Security finish-line (2026-12-07): the 'admin' alias used to
    // resolve to the owner account AFTER the lockout key was computed,
    // so 'admin' and the owner's real email had separate 5-failure
    // budgets for the same account. Resolve the alias first: one
    // account, one budget.
    const email = ident === 'admin' ? 'ahmed99220022@gmail.com' : ident;
    const keys = this.reserveLoginAttempts(`email:${email}`, ip);
    // Username alias (Ahmed 2026-11-27): `admin` logs in as the owner
    // account (email ahmed99220022@gmail.com). R35 (D-69): the alias
    // resolves ONLY that account — never an arbitrary admin-role user.
    const u = await this.users.findOne({ where: { email } });
    const ok = await bcrypt.compare(dto.password, u?.passwordHash ?? AuthService.DUMMY_HASH);
    if (!u || !ok) {
      throw new UnauthorizedException('البريد الإلكتروني أو كلمة المرور غير صحيحة');
    }
    // Unified login: an ACTIVE employee record vouches for the account
    // (see hasActiveEmployee) — an employee created with an email
    // never went through email activation either. Everyone else keeps
    // the gate exactly as before.
    if (!u.emailVerified && !(await this.hasActiveEmployee(u.id))) {
      this.releaseLoginAttempts(keys);
      throw new UnauthorizedException('الحساب غير مفعّل — أدخل كود التفعيل المكوّن من 6 أرقام المرسل إلى بريدك الإلكتروني');
    }
    if (u.status !== 'active') { this.releaseLoginAttempts(keys); throw new UnauthorizedException(accountStatusLoginMessageAr(u.status)); }
    this.clearLoginAttempts(keys);
    return this.authPayload(u, 'email');
  }

  /** Self password change. Accepts the current password — which may be a
   *  temporary one (employee temp password / admin reset) — and clears the
   *  forced-change flag. */
  async changePassword(userId: string, dto: ChangePasswordDto) {
    assertPasswordByteCap(dto.newPassword); // R4-D463: set only — currentPassword stays uncapped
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
    this.reserveLoginAttempt(key);
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) { this.releaseLoginAttempt(key); throw new UnauthorizedException('المستخدم غير موجود'); }
    if (!(await bcrypt.compare(dto.currentPassword, u.passwordHash))) {
      throw new UnauthorizedException('كلمة المرور الحالية غير صحيحة');
    }
    u.passwordHash = await bcrypt.hash(dto.newPassword, 10);
    u.mustChangePassword = false;
    u.tokenVersion = (u.tokenVersion ?? 0) + 1;
    await this.users.save(u);
    this.clearLoginFailures(key);
    return { changed: true, token: await this.token(u) };
  }

  /** R56 (NEW-3) — server-side logout: bump the user's token version
   *  so every JWT issued before this call (this session on this device
   *  AND any other device/session of the same account) stops passing
   *  the guard. Atomic single-statement increment — no read-modify-write
   *  race between two concurrent logouts, and a repeated logout with an
   *  already-dead token never reaches here (the guard 401s it first).
   *  The next sign-in issues a token with the NEW version, so re-login
   *  works immediately; other users' versions are untouched. */
  async logout(userId: string) {
    // ONE atomic statement: bump tokenVersion AND clear the
    // revocation nonce. The previous increment-then-clear pair had
    // a race where a sign-in landing between them had its fresh
    // nonce hash cleared, silently disabling its offline logout.
    try {
      await this.users.createQueryBuilder().update(User)
        .set({ tokenVersion: () => '"tokenVersion" + 1', logoutNonceHash: null })
        .where('id = :id', { id: userId })
        .execute();
    } catch {
      // Pre-migration DB (column missing): revocation must still land.
      await this.users.increment({ id: userId }, 'tokenVersion', 1);
    }
    // OFF-02: online logout stays all-device (tokenVersion bump
    // above); stamp every live registry row too so no row outlives
    // the sessions it could revoke. Best-effort — the tv bump alone
    // already rejects every outstanding token.
    try {
      await this.logoutNonces?.update(
        { userId, revokedAt: IsNull() }, { revokedAt: new Date() });
    } catch { /* pre-migration DB: tv bump already landed */ }
    return { loggedOut: true };
  }

  /** Team B (offline logout) — complete a logout that happened
   *  offline. Unauthenticated by design: the nonce is the proof, and
   *  it authorises ONLY revocation. Wrong/replayed nonce is a
   *  silent {loggedOut:false} — no account-existence oracle, no
   *  error the client would retry forever. OFF-02: completion
   *  revokes exactly that session's registry row; a newer sign-in
   *  on another device neither invalidates it nor is revoked by
   *  it. */
  async logoutPending(userId: unknown, nonce: unknown) {
    if (typeof userId !== 'string' || !UUID_RE.test(userId)) {
      return { loggedOut: false };
    }
    if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 256) {
      return { loggedOut: false };
    }
    // OFF-02 registry first: conditionally stamp exactly this
    // session's row (one atomic UPDATE … WHERE userId AND nonceHash
    // AND revokedAt IS NULL). No tokenVersion bump — the user's
    // other devices stay signed in, and a second device's sign-in
    // cannot invalidate this completion. Replay/wrong nonce affect
    // 0 rows. The guard's lo-row check is what then rejects the
    // copied token.
    if (this.logoutNonces) {
      try {
        const res = await this.logoutNonces.update(
          { userId, nonceHash: hashLogoutNonce(nonce), revokedAt: IsNull() },
          { revokedAt: new Date() });
        if ((res.affected ?? 0) > 0) return { loggedOut: true };
      } catch { /* pre-migration DB: fall through to the legacy slot */ }
    }
    // Legacy fallback (pre-registry token): conditional atomic
    // update on the single users slot. Verify-and-revoke in one
    // statement — the previous findOne-verify-then-logout sequence
    // raced a concurrent sign-in and could revoke the fresh
    // session. This path still bumps tokenVersion (all devices):
    // a legacy nonce has no per-session row to stamp.
    try {
      const res = await this.users.createQueryBuilder().update(User)
        .set({ tokenVersion: () => '"tokenVersion" + 1', logoutNonceHash: null })
        .where('id = :id AND "logoutNonceHash" = :h', { id: userId, h: hashLogoutNonce(nonce) })
        .execute();
      return { loggedOut: (res.affected ?? 0) > 0 };
    } catch {
      return { loggedOut: false }; /* pre-migration DB: nothing stored */
    }
  }

  async me(userId: string) {
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new UnauthorizedException('المستخدم غير موجود');
    const b = await this.sessionBinding(userId);
    return {
      id: u.id, phone: u.phone ?? null, email: u.email ?? null,
      fullName: u.fullName, role: u.role, status: u.status,
      gender: u.gender ?? null,
      canAds: u.canAds ?? true,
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
      canReview: u.canReview ?? true,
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
    if (dto.fullName !== undefined) u.fullName = dto.fullName.trim();
    if (dto.gender !== undefined) {
      if (!isValidGender(dto.gender)) {
        throw new BadRequestException("النوع يجب أن يكون «ذكر» أو «أنثى»");
      }
      u.gender = normalizeGender(dto.gender);
    }
    if (dto.phone !== undefined) {
      const phone = normalizeEgyptianPhone(dto.phone);
      if (!isEgyptianMobile(phone)) {
        throw new BadRequestException('رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)');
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
      // Team L (phone squatting): the caller is an activated account
      // (guard); an unproven squatter holding the number is detached
      // instead of blocking him forever. Proven holders still block.
      if (!(await this.detachUnprovenPhone(phone, u.id))) {
        throw new BadRequestException('رقم الموبايل مسجّل بالفعل لحساب آخر');
      }
      // F32 (profile-change rule — Ahmed 2026-12-07 18:14): changing
      // the phone of an account that already HAS a real one needs
      // management approval — the customer/vendor contacts management
      // on WhatsApp 01091463109 instead of changing it here. Adding
      // a phone to a legacy account that has none (R61/R44: phone
      // NULL or the legacy placeholder) stays allowed — it is an
      // add, not a change — and re-saving the SAME number is a no-op.
      if (realPhone(u.phone) && phone !== realPhone(u.phone)) {
        throw new ForbiddenException('تغيير رقم الهاتف يحتاج موافقة الإدارة — تواصل مع الإدارة على واتساب 01091463109 واطلب تغيير رقمك');
      }
      u.phone = phone;
    }
    await this.users.save(u);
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
  async impersonateEmployee(adminId: string, employeeId: string) {
    const admin = await this.users.findOne({ where: { id: adminId } });
    if (!admin || admin.role !== 'admin') throw new ForbiddenException('الدخول كموظف لمالك المنصة بس');
    // R55: a non-UUID employeeId must 404, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(employeeId)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id: employeeId } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    if (e.accountStatus !== 'active') throw new BadRequestException('حالة حساب الموظف: ' + e.accountStatus);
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
    if (u.role === 'admin') throw new ForbiddenException('ماينفعش الدخول كمالك المنصة بصفة موظف');
    if (u.status !== 'active') throw new BadRequestException(accountStatusLoginMessageAr(u.status));
    const payload = await this.authPayload(u, 'impersonate', {
      impersonatedBy: admin.id, impersonatedByName: admin.fullName,
    });
    return { ...payload, employeeId: e.id, jobTitle: e.jobTitle, impersonated: true, impersonatedBy: admin.id };
  }

  /** Issue a 6-digit phone code (hashed, 10-min expiry). Shared by the
   *  login-OTP request and the R35 phone-activation flow (register).
   *  DEV ONLY: no SMS provider is connected yet — the code is returned
   *  so the flow can be tested. Production must send it by SMS and
   *  never return it. */
  private async issuePhoneCode(
    phone: string, purpose = 'activation',
    pending?: { pendingPasswordHash: string; pendingFullName: string; pendingPhone: string; pendingGender: string | null },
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
    await this.otps.update({ phone, purpose, usedAt: IsNull() }, { usedAt: new Date() });
    await this.otps.save(this.otps.create({
      phone, purpose, codeHash: await bcrypt.hash(code, 10),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      ...(pending ?? {}),
    }));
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
      return { phone, purpose, devOnly: false, codeSent: false, note: 'SMS provider not connected — activation code is not returned in production' };
    }
    return { phone, purpose, devOnly: true, code, note: 'SMS provider not connected — code returned for dev testing only' };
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
  async verifyPhoneOtp(phone: string, code: string, password?: string) {
    const otp = await this.otps.findOne({
      where: { phone, purpose: 'activation' }, order: { createdAt: 'DESC' },
    });
    if (!otp || otp.usedAt || otp.expiresAt < new Date()) {
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    }
    await this.reserveOtpAttempt(otp);
    if (!(await bcrypt.compare(code, otp.codeHash))) {
      throw new BadRequestException('كود التفعيل غير صحيح');
    }
    const u = await this.users.findOne({ where: { phone } });
    if (!u) throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    await this.assertVerifyPassword(u, otp, password);
    // R35 (D8): claim the code ATOMICALLY (see verifyEmail).
    const claimed = await this.otps.update({ id: otp.id, usedAt: IsNull() }, { usedAt: new Date() });
    if ((claimed.affected ?? 0) !== 1) {
      throw new BadRequestException('كود التفعيل غير صحيح أو منتهي الصلاحية');
    }
    await this.applyPendingCredential(u, otp);
    u.phoneVerified = true;
    // Role-audit fix round (F27): the code flow is what activated this
    // account — first activation wins, never overwrite a method already
    // recorded (e.g. an earlier owner vouch).
    if (!u.activationMethod) u.activationMethod = 'code';
    await this.users.save(u);
    return this.authPayload(u, 'verify-phone');
  }

  /** R35 (S11-D-01) — re-issue the phone activation code. Without this
   *  a user who closed the page before verifying could never activate
   *  (register() is the only other issuer, and it 400s on a known
   *  phone). Mirrors resendEmailCode. */
  async resendPhoneCode(phone: string) {
    // نفس منع التعداد بتاع الإيميل: رد عام واحد، والإصدار الفعلي
    // للحساب الموجود غير الموثّق بس.
    const u = await this.users.findOne({ where: { phone } });
    if (u && !u.phoneVerified && !u.emailVerified) {
      return this.issuePhoneCode(phone, 'activation');
    }
    return { phone, purpose: 'activation', devOnly: false, codeSent: false };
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
    if (!code) throw new NotFoundException('لا يوجد بريد تفعيل مسجّل لهذا العنوان');
    return { email: em, code };
  }

  /** R35 (S11-D-06) — owner notification on every new registration
   *  (standing order: owner notified of everything). Best-effort:
   *  a notification failure must never break the registration itself.
   *  Kept in the controller (not in registerEmail/register internals)
   *  so the R35 W-Email work on the code-issuing path is untouched. */
  private async notifyAdminsRegistration(fullName: string, contact: string) {
    try {
      const admins = await this.ds.getRepository(User).find({ where: { role: 'admin', status: 'active' } });
      const notifications = this.ds.getRepository(Notification);
      for (const a of admins) {
        const _prep = prepareNotification(a.id, 'registration', 'تسجيل جديد',
          `مستخدم جديد سجّل في المنصة: «${fullName}» (${contact})`, { customerName: fullName });
        await notifications.save(notifications.create({
          userId: a.id, type: 'registration', titleAr: _prep.titleAr,
          bodyAr: _prep.bodyAr, data: _prep.data,
        }));
        // F32: the owner's registration notice also pushes to his devices.
        try {
          await this.push.sendToUser(a.id, { title: _prep.titleAr, body: _prep.bodyAr, url: _prep.url });
        } catch { /* best-effort only */ }
      }
    } catch { /* best effort — never block registration */ }
  }

  @Post('register')
  async register(@Body(new ValidationPipe({ whitelist: true })) dto: RegisterDto) {
    const r = await this.svc.register(dto);
    await this.notifyAdminsRegistration(dto.fullName, dto.phone);
    return r;
  }

  @Post('login')
  login(@Body(new ValidationPipe({ whitelist: true })) dto: LoginDto, @Req() req: { ip?: string }) {
    return this.svc.login(dto, req?.ip);
  }

  /** R35 (S11-D-01) — phone activation: verify the 6-digit code issued
   *  at POST /auth/register; activates the account and returns its
   *  first token. */
  @Post('verify-phone')
  verifyPhone(@Body(new ValidationPipe({ whitelist: true })) dto: VerifyPhoneDto) {
    return this.svc.verifyPhoneOtp(dto.phone, dto.code, dto.password);
  }

  @Post('resend-phone-code')
  resendPhoneCode(@Body('phone') phone: string) {
    if (!phone) throw new BadRequestException('رقم الموبايل إجباري');
    return this.svc.resendPhoneCode(phone);
  }

  @Post('register-email')
  async registerEmail(@Body(new ValidationPipe({ whitelist: true })) dto: RegisterEmailDto) {
    const r = await this.svc.registerEmail(dto);
    await this.notifyAdminsRegistration(dto.fullName, dto.email);
    return r;
  }

  @Post('verify-email')
  verifyEmail(@Body(new ValidationPipe({ whitelist: true })) dto: VerifyEmailDto) {
    return this.svc.verifyEmail(dto.email, dto.code, dto.password);
  }

  @Post('resend-code')
  resendCode(@Body(new ValidationPipe({ whitelist: true })) dto: ResendCodeDto) {
    return this.svc.resendEmailCode(dto.email);
  }

  @Post('login-email')
  loginEmail(@Body(new ValidationPipe({ whitelist: true })) dto: LoginEmailDto, @Req() req: { ip?: string }) {
    return this.svc.loginEmail(dto, req?.ip);
  }

  @UseGuards(JwtAuthGuard)
  @Post('change-password')
  changePassword(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: ChangePasswordDto) {
    return this.svc.changePassword(u.id, dto);
  }

  /** R56 (NEW-3) — server-side logout (see AuthService.logout). The
   *  frontend calls this from doLogout()/empLogout() BEFORE clearing
   *  local state, fire-and-forget: local logout always proceeds even
   *  if the call fails (offline), the token is already dead server-side
   *  only when this call lands. Allowlisted in the guard so a
   *  mustChangePassword / unactivated account can still log out. */
  @UseGuards(JwtAuthGuard)
  @Post('logout')
  logout(@CurrentUser() u: AuthedUser) {
    return this.svc.logout(u.id);
  }

  /** Team B (offline logout): complete a pending offline logout.
   *  No guard — the bearer token was destroyed locally at logout;
   *  the per-session revocation nonce in the body is the proof
   *  (see AuthService.logoutPending). */
  @Post('logout-pending')
  logoutPending(@Body() b: { userId?: unknown; nonce?: unknown }) {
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
  impersonate(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: ImpersonateDto) {
    return this.svc.impersonateEmployee(u.id, dto.employeeId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  me(@CurrentUser() u: AuthedUser) {
    return this.svc.me(u.id);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  updateMe(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: UpdateMeDto) {
    return this.svc.updateMe(u.id, dto);
  }

  /** Effective permissions for the caller — the frontend uses this exact
   *  list to HIDE screens/buttons the role may not use. The server still
   *  enforces the same list on every endpoint (see rbac.ts). */
  @UseGuards(JwtAuthGuard)
  @Get('permissions')
  async permissions(@CurrentUser() u: AuthedUser) {
    const eff = await effectivePermissions(this.ds, u);
    const b = await this.svc.sessionBinding(u.id);
    return {
      role: u.role, permissions: eff.permissions,
      ...b, scopeVendorId: eff.scopeVendorId,
    };
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([User, OtpCode, Employee, Vendor, Courier, AuditLog, RoleEntity, VendorTeamMember, LogoutNonce]),
    MailModule,
    PushModule,
    JwtModule.registerAsync({      global: true,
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
          if (isProductionLike() && secret.length < 32) {
            throw new Error('JWT_SECRET is too short for production (need >= 32 random chars)');
          }
          return { secret, signOptions: jwtExpiresInSeconds() > 0 ? { expiresIn: jwtExpiresInSeconds() } : {} };
        }
        // Random per-boot secret ONLY in explicit local dev/test;
        // production-like envs fail closed even with LOCAL_DEV=true.
        if (!isLocalDevEnv()) {
          throw new Error('JWT_SECRET is not set — refusing to sign tokens with a fallback secret');
        }
        console.warn('[auth] JWT_SECRET not set — using a random per-boot secret (local dev only)');
        return { secret: crypto.randomBytes(32).toString('hex'), signOptions: jwtExpiresInSeconds() > 0 ? { expiresIn: jwtExpiresInSeconds() } : {} };
      },
    }),
  ],
  providers: [AuthService],
  controllers: [AuthController],
  exports: [AuthService],
})
export class AuthModule {}
