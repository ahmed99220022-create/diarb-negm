// Auth module: register/login (phone + password, JWT), OTP stub.
// OTP: SMS provider is NOT connected yet (see README § "Not yet connected").
// In dev, /auth/otp/request returns the code in the response flagged
// devOnly:true so flows can be tested; in production it must be delivered
// by SMS only and the code must never be returned.
import {
  Module, Injectable, Controller, Post, Patch, Get, Body, Query, BadRequestException,
  UnauthorizedException, ForbiddenException, NotFoundException,
  UseGuards, ValidationPipe, HttpException, HttpStatus,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtModule, JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { IsString, IsOptional, IsIn, MinLength, IsEmail, IsBoolean } from 'class-validator';
import { User, OtpCode, Employee, Vendor, Courier } from '../entities';
import type { Role } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { effectivePermissions } from '../rbac';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import { MailerService } from '../mail/mailer.service';
import { MailModule } from '../mail/mail.module';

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
  courier: { id: string; status: string; availability: string } | null;
}

export class RegisterDto {
  @IsString() phone!: string;
  @IsString() @MinLength(6) password!: string;
  @IsString() fullName!: string;
  @IsOptional() @IsIn(['customer', 'vendor', 'courier']) role?: Role;
  @IsOptional() @IsString() city?: string;
}
export class LoginDto {
  @IsString() phone!: string;
  @IsString() password!: string;
}
/** Email signup (the app's form: name + email + password, no role choice).
 *  The account is created UNVERIFIED; a 6-digit activation code is issued
 *  (POST /auth/verify-email) and NO token is returned until it is verified. */
export class RegisterEmailDto {
  @IsString() fullName!: string;
  @IsEmail() email!: string;
  @IsString() @MinLength(6) password!: string;
}
export class VerifyEmailDto {
  @IsEmail() email!: string;
  @IsString() code!: string;
}
export class ResendCodeDto {
  @IsEmail() email!: string;
}
/** Email login. The identifier may also be the username `admin`, which is
 *  an alias for the owner account (email ahmed99220022@gmail.com, role
 *  admin) — so it is validated as a plain string, not as an email address. */
export class LoginEmailDto {
  @IsString() email!: string;
  @IsString() password!: string;
}
export class ChangePasswordDto {
  @IsString() currentPassword!: string;
  @IsString() @MinLength(6) newPassword!: string;
}
/** R35 (F-LocalOnly, D-71): the «بيانات حسابك» save (saveRegProfile)
 *  edited the local customer mirror only. The display name now has a
 *  server write-through. Email is deliberately NOT editable here: it
 *  is the login identity and the activation-code destination — changing
 *  it without re-verification could lock the account out of email codes.
 *  The frontend shows the email read-only. */
export class UpdateMeDto {
  @IsString() @MinLength(2) fullName!: string;
}
/** Employee login (the app's «دخول الموظف» screen: name select + password).
 *  Resolved server-side via the employee record — no phone is exposed. */
export class EmployeeLoginDto {
  @IsString() employeeId!: string;
  @IsString() password!: string;
}
/** Owner impersonates an employee (fix round 3, F3 — «تصرّف كموظف»). */
export class ImpersonateDto {
  @IsString() employeeId!: string;
}

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(OtpCode) private otps: Repository<OtpCode>,
    @InjectRepository(Employee) private employees: Repository<Employee>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    private jwt: JwtService,
    private mailer: MailerService,
  ) {}

  /** Resolve the session binding for a user: employee record, owned
   *  vendors, courier record. A user with no linked records gets nulls
   *  (plain customer). */
  async sessionBinding(userId: string): Promise<SessionBinding> {
    const [emp, mine, cour] = await Promise.all([
      this.employees.findOne({ where: { userId } }),
      this.vendors.find({ where: { ownerId: userId } }),
      this.couriers.findOne({ where: { userId } }),
    ]);
    const approved = mine.filter((v) => v.status === 'approved');
    const primary = approved[0] ?? mine[0] ?? null;
    return {
      employee: emp ? {
        id: emp.id, jobTitle: emp.jobTitle,
        departmentId: emp.departmentId ?? null,
        accountStatus: emp.accountStatus, hireDate: emp.hireDate ?? null,
      } : null,
      vendorId: primary ? primary.id : null,
      vendorIds: mine.map((v) => v.id),
      courier: cour ? {
        id: cour.id, status: cour.status, availability: cour.availability,
      } : null,
    };
  }

  private async token(u: User) {
    const b = await this.sessionBinding(u.id);
    return this.jwt.sign({
      sub: u.id, phone: u.phone ?? null, role: u.role,
      employeeId: b.employee?.id ?? null, vendorId: b.vendorId,
    });
  }
  private async authPayload(u: User) {
    const b = await this.sessionBinding(u.id);
    return {
      id: u.id, phone: u.phone ?? null, email: u.email ?? null,
      fullName: u.fullName, role: u.role, token: await this.token(u),
      mustChangePassword: u.mustChangePassword ?? false,
      ...b,
    };
  }
  private makeCode() { return String(Math.floor(100000 + Math.random() * 900000)); }

  async register(dto: RegisterDto) {
    const existing = await this.users.findOne({ where: { phone: dto.phone } });
    if (existing) throw new BadRequestException('Phone already registered');
    const u = this.users.create({
      phone: dto.phone,
      passwordHash: await bcrypt.hash(dto.password, 10),
      fullName: dto.fullName,
      role: dto.role ?? 'customer',
      city: dto.city,
    });
    // Fix round 10 — the pre-check above cannot stop a race: two
    // parallel registers for one phone both pass it, and the UNIQUE
    // index on users.phone rejects the second insert with 23505.
    // That is a 400 'already registered', never a 500.
    try {
      await this.users.save(u);
    } catch (e) {
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
        throw new BadRequestException('Phone already registered');
      }
      throw e;
    }
    return { id: u.id, phone: u.phone, fullName: u.fullName, role: u.role, token: await this.token(u), ...(await this.sessionBinding(u.id)) };
  }

  async login(dto: LoginDto) {
    const u = await this.users.findOne({ where: { phone: dto.phone } });
    if (!u || !(await bcrypt.compare(dto.password, u.passwordHash))) {
      throw new UnauthorizedException('Invalid phone or password');
    }
    if (u.status !== 'active') throw new UnauthorizedException('Account is ' + u.status);
    return this.authPayload(u);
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
  private async assertResendCooldown(email: string, purpose = 'activation') {
    const latest = await this.otps.findOne({
      where: { email, purpose }, order: { createdAt: 'DESC' },
    });
    if (
      latest &&
      Date.now() - latest.createdAt.getTime() <
        AuthService.RESEND_COOLDOWN_MS
    ) {
      throw new HttpException(
        'Please wait a minute before requesting a new code',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async issueEmailCode(email: string, purpose = 'activation', fullName = '') {
    await this.assertResendCooldown(email, purpose);
    const code = this.makeCode();
    await this.otps.save(this.otps.create({
      email, purpose, codeHash: await bcrypt.hash(code, 10),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    }));
    await this.mailer.sendActivationCode(email, code, fullName);
    return { email, purpose, sent: true };
  }

  async registerEmail(dto: RegisterEmailDto) {
    const email = dto.email.trim().toLowerCase();
    const existing = await this.users.findOne({ where: { email } });
    if (existing) {
      if (existing.emailVerified) throw new BadRequestException('Email already registered');
      // Unverified account (e.g. the first activation email never
      // arrived / sending failed): re-issue a fresh code instead of
      // blocking the user with 'already registered'.
      const code = await this.issueEmailCode(email, 'activation', existing.fullName);
      return { ...code, id: existing.id, email: existing.email, fullName: existing.fullName, reissued: true };
    }
    const u = this.users.create({
      phone: null,
      email,
      passwordHash: await bcrypt.hash(dto.password, 10),
      fullName: dto.fullName,
      role: 'customer',
      emailVerified: false,
    });
    // Fix round 10 (duplicate-email race, verified live 2026-11-29):
    // the pre-check above is NOT enough — two parallel registers for
    // one fresh email both pass it. The UNIQUE index on users.email
    // (entities.ts) rejects the second insert with 23505; that maps
    // here to 400 'Email already registered', never a 500, and no
    // second account row is ever created.
    try {
      await this.users.save(u);
    } catch (e) {
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
        throw new BadRequestException('Email already registered');
      }
      throw e;
    }
    const code = await this.issueEmailCode(email, 'activation', dto.fullName);
    return { ...code, id: u.id, email: u.email, fullName: u.fullName };
  }

  async resendEmailCode(email: string) {
    const u = await this.users.findOne({ where: { email: email.trim().toLowerCase() } });
    if (!u) throw new BadRequestException('Email not registered');
    if (u.emailVerified) throw new BadRequestException('Email already verified');
    return this.issueEmailCode(u.email!, 'activation', u.fullName);
  }

  async verifyEmail(email: string, code: string) {
    const em = email.trim().toLowerCase();
    const otp = await this.otps.findOne({
      where: { email: em, purpose: 'activation' }, order: { createdAt: 'DESC' },
    });
    if (!otp || otp.usedAt || otp.expiresAt < new Date()) {
      throw new BadRequestException('Activation code invalid or expired');
    }
    if (!(await bcrypt.compare(code, otp.codeHash))) {
      otp.attempts += 1; await this.otps.save(otp);
      throw new BadRequestException('Wrong activation code');
    }
    otp.usedAt = new Date(); await this.otps.save(otp);
    const u = await this.users.findOne({ where: { email: em } });
    if (!u) throw new BadRequestException('Email not registered');
    u.emailVerified = true;
    await this.users.save(u);
    return this.authPayload(u);
  }

  async loginEmail(dto: LoginEmailDto) {
    const ident = dto.email.trim();
    // Username alias (Ahmed 2026-11-27): `admin` logs in as the owner
    // account (email ahmed99220022@gmail.com, role admin). Anything else is
    // resolved as an email address, as before.
    const u = ident.toLowerCase() === 'admin'
      ? await this.users.findOne({ where: { role: 'admin' } })
      : await this.users.findOne({ where: { email: ident.toLowerCase() } });
    if (!u || !(await bcrypt.compare(dto.password, u.passwordHash))) {
      throw new UnauthorizedException('Invalid email or password');
    }
    if (!u.emailVerified) {
      throw new UnauthorizedException('Account not activated — enter the 6-digit code sent to your email');
    }
    if (u.status !== 'active') throw new UnauthorizedException('Account is ' + u.status);
    return this.authPayload(u);
  }

  /** Self password change. Accepts the current password — which may be a
   *  temporary one (employee temp password / admin reset) — and clears the
   *  forced-change flag. */
  async changePassword(userId: string, dto: ChangePasswordDto) {
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new UnauthorizedException('User not found');
    if (!(await bcrypt.compare(dto.currentPassword, u.passwordHash))) {
      throw new UnauthorizedException('Current password is incorrect');
    }
    u.passwordHash = await bcrypt.hash(dto.newPassword, 10);
    u.mustChangePassword = false;
    await this.users.save(u);
    return { changed: true };
  }

  async me(userId: string) {
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new UnauthorizedException('User not found');
    const b = await this.sessionBinding(userId);
    return {
      id: u.id, phone: u.phone ?? null, email: u.email ?? null,
      fullName: u.fullName, role: u.role, status: u.status,
      canAds: u.canAds ?? true,
      emailVerified: u.emailVerified ?? false,
      mustChangePassword: u.mustChangePassword ?? false,
      canReview: u.canReview ?? true,
      ...b,
    };
  }

  /** R35 (F-LocalOnly, D-71): update the caller's own display name.
   *  Email is not editable here (see UpdateMeDto). Returns the same
   *  shape as me() so the frontend can re-apply the session. */
  async updateMe(userId: string, dto: UpdateMeDto) {
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new UnauthorizedException('User not found');
    u.fullName = dto.fullName.trim();
    await this.users.save(u);
    return this.me(userId);
  }

  /** Employee login by employee-record id (the app's name-select screen). */
  async employeeLogin(dto: EmployeeLoginDto) {
    const e = await this.employees.findOne({ where: { id: dto.employeeId } });
    if (!e) throw new UnauthorizedException('Invalid employee or password');
    if (e.accountStatus !== 'active') throw new UnauthorizedException('Employee account is ' + e.accountStatus);
    const u = await this.users.findOne({ where: { id: e.userId } });
    if (!u || !(await bcrypt.compare(dto.password, u.passwordHash))) {
      throw new UnauthorizedException('Invalid employee or password');
    }
    if (u.status !== 'active') throw new UnauthorizedException('Account is ' + u.status);
    const payload = await this.authPayload(u);
    return { ...payload, employeeId: e.id, jobTitle: e.jobTitle };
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
    if (!admin || admin.role !== 'admin') throw new ForbiddenException('Only the owner can impersonate');
    const e = await this.employees.findOne({ where: { id: employeeId } });
    if (!e) throw new NotFoundException('Employee not found');
    if (e.accountStatus !== 'active') throw new BadRequestException('Employee account is ' + e.accountStatus);
    const u = await this.users.findOne({ where: { id: e.userId } });
    if (!u) throw new NotFoundException('Employee user not found');
    if (u.status !== 'active') throw new BadRequestException('Account is ' + u.status);
    const payload = await this.authPayload(u);
    return { ...payload, employeeId: e.id, jobTitle: e.jobTitle, impersonated: true, impersonatedBy: admin.id };
  }

  /** Public name list for the «دخول الموظف» select — names only, no
   *  credentials, phones or emails. Only active employee accounts. */
  async listPublicEmployees() {
    const list = await this.employees.find({ where: { accountStatus: 'active' }, order: { createdAt: 'ASC' } });
    const users = await this.users.find();
    const uById = new Map(users.map((u) => [u.id, u.fullName]));
    return list
      .filter((e) => uById.has(e.userId))
      .map((e) => ({ id: e.id, fullName: uById.get(e.userId)! }));
  }

  async requestOtp(phone: string, purpose = 'login') {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    await this.otps.save(this.otps.create({
      phone, purpose, codeHash: await bcrypt.hash(code, 10),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    }));
    // DEV ONLY: no SMS provider connected yet — return the code so the flow
    // can be tested. Production must send it by SMS and never return it.
    return { phone, purpose, devOnly: true, code, note: 'SMS provider not connected — code returned for dev testing only' };
  }

  async verifyOtp(phone: string, code: string, purpose = 'login') {
    const otp = await this.otps.findOne({
      where: { phone, purpose }, order: { createdAt: 'DESC' },
    });
    if (!otp || otp.usedAt || otp.expiresAt < new Date()) {
      throw new BadRequestException('OTP invalid or expired');
    }
    if (!(await bcrypt.compare(code, otp.codeHash))) {
      otp.attempts += 1; await this.otps.save(otp);
      throw new BadRequestException('Wrong OTP code');
    }
    otp.usedAt = new Date(); await this.otps.save(otp);
    return { phone, verified: true };
  }
}

@Controller('auth')
export class AuthController {
  constructor(
    private svc: AuthService,
    @InjectDataSource() private ds: DataSource,
    private mailer: MailerService,
  ) {}

  /**
   * R35 test-only endpoint: retrieve the latest activation code the
   * file-outbox mailer recorded for an address. The E2E harness used
   * to read the code from the register response / the on-screen box;
   * both are gone now, so the harness uses this instead.
   *
   * HARD GATE: 404 whenever NODE_ENV === 'production', so the live
   * app can never expose a code. It also returns 404 when SMTP is
   * configured (the code then exists only in the real inbox).
   */
  @Get('_test/last-code')
  testLastCode(@Query('email') email: string) {
    if (process.env.NODE_ENV === 'production') throw new NotFoundException();
    if (!email) throw new BadRequestException('email is required');
    const em = email.trim().toLowerCase();
    const code = this.mailer.lastFileCode(em);
    if (!code) throw new NotFoundException('No activation email recorded for this address (file outbox only)');
    return { email: em, code };
  }

  @Post('register')
  register(@Body(new ValidationPipe({ whitelist: true })) dto: RegisterDto) {
    return this.svc.register(dto);
  }

  @Post('login')
  login(@Body(new ValidationPipe({ whitelist: true })) dto: LoginDto) {
    return this.svc.login(dto);
  }

  @Post('otp/request')
  requestOtp(@Body('phone') phone: string) {
    if (!phone) throw new BadRequestException('phone is required');
    return this.svc.requestOtp(phone);
  }

  @Post('otp/verify')
  verifyOtp(@Body() b: { phone: string; code: string }) {
    return this.svc.verifyOtp(b.phone, b.code);
  }

  @Post('register-email')
  registerEmail(@Body(new ValidationPipe({ whitelist: true })) dto: RegisterEmailDto) {
    return this.svc.registerEmail(dto);
  }

  @Post('verify-email')
  verifyEmail(@Body(new ValidationPipe({ whitelist: true })) dto: VerifyEmailDto) {
    return this.svc.verifyEmail(dto.email, dto.code);
  }

  @Post('resend-code')
  resendCode(@Body(new ValidationPipe({ whitelist: true })) dto: ResendCodeDto) {
    return this.svc.resendEmailCode(dto.email);
  }

  @Post('login-email')
  loginEmail(@Body(new ValidationPipe({ whitelist: true })) dto: LoginEmailDto) {
    return this.svc.loginEmail(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post('change-password')
  changePassword(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: ChangePasswordDto) {
    return this.svc.changePassword(u.id, dto);
  }

  @Post('employee-login')
  employeeLogin(@Body(new ValidationPipe({ whitelist: true })) dto: EmployeeLoginDto) {
    return this.svc.employeeLogin(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post('impersonate')
  impersonate(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: ImpersonateDto) {
    return this.svc.impersonateEmployee(u.id, dto.employeeId);
  }

  @Get('employees')
  publicEmployees() {
    return this.svc.listPublicEmployees();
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
      role: u.role, permissions: eff.permissions, scopeVendorId: eff.scopeVendorId,
      ...b,
    };
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([User, OtpCode, Employee, Vendor, Courier]),
    MailModule,
    JwtModule.register({
      global: true,
      secret: process.env.JWT_SECRET ?? 'diarb-negm-dev-secret-change-me',
      signOptions: { expiresIn: '30d' },
    }),
  ],
  providers: [AuthService],
  controllers: [AuthController],
  exports: [AuthService],
})
export class AuthModule {}
