// Unified login — one login for everyone: an employee signs in with
// phone/email + password through POST /auth/login / /auth/login-email,
// and the app knows the name belongs to the team from the account's
// own Employee record. Unit-level: AuthService with stub repositories
// and a real JwtService (same pattern as logout.spec.ts /
// auth-lockout.spec.ts — no DB, no HTTP).
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.module';

const PW = 'TempPass123';
const HASH = bcrypt.hashSync(PW, 10);

type Row = Record<string, unknown>;

function userRow(over: Row): Row {
  return {
    id: 'u-1',
    phone: '01099990001',
    email: null,
    fullName: 'موظف اختبار',
    role: 'customer',
    passwordHash: HASH,
    phoneVerified: false,
    emailVerified: false,
    status: 'active',
    mustChangePassword: false,
    tokenVersion: 0,
    ...over,
  };
}

function empRow(over: Row): Row {
  return {
    id: 'e-1',
    userId: 'u-1',
    jobTitle: 'كاشير',
    departmentId: null,
    accountStatus: 'active',
    hireDate: null,
    ...over,
  };
}

function makeService(
  usersByKey: Map<string, Row>,
  empsByUser: Map<string, Row | null>,
  vendorsByUser: Map<string, Row[]> = new Map(),
) {
  const users = {
    findOne: jest.fn(({ where }: { where: Row }) => {
      if (where.phone)
        return Promise.resolve(
          usersByKey.get(`phone:${where.phone as string}`) ?? null,
        );
      if (where.email)
        return Promise.resolve(
          usersByKey.get(`email:${where.email as string}`) ?? null,
        );
      if (where.id)
        return Promise.resolve(
          [...usersByKey.values()].find((u) => u.id === where.id) ?? null,
        );
      return Promise.resolve(null);
    }),
  };
  const employees = {
    findOne: jest.fn(({ where }: { where: Row }) =>
      Promise.resolve(empsByUser.get(where.userId as string) ?? null),
    ),
  };
  const vendors = {
    find: jest.fn(({ where }: { where: Row }) =>
      Promise.resolve(vendorsByUser.get(where.ownerId as string) ?? []),
    ),
  };
  const couriers = { findOne: jest.fn(() => Promise.resolve(null)) };
  // F12a — audit stub records the login rows the service writes.
  const audit = {
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: unknown) => Promise.resolve(x)),
  };
  const roles = { findOne: jest.fn(() => Promise.resolve(null)) };
  const jwt = new JwtService({ secret: 'unilogin-test-secret' });
  const svc = new AuthService(
    users as never,
    {} as never,
    employees as never,
    vendors as never,
    couriers as never,
    audit as never,
    roles as never,
    jwt,
    { sendMail: jest.fn() } as never,
  );
  return { svc, jwt, audit };
}

describe('unified login — employee signs in like everyone else', () => {
  it('phone login: active employee with NO verification flags signs in, binding carries the employee record', async () => {
    const u = userRow({
      id: 'u-emp',
      phone: '01000000200',
      fullName: 'منى عبد الله',
    });
    const { svc, jwt } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([
        ['u-emp', empRow({ id: 'e-mona', userId: 'u-emp', jobTitle: 'موظفة' })],
      ]),
    );
    const r = await svc.login({ phone: '01000000200', password: PW });
    expect(r.employee).toEqual(
      expect.objectContaining({
        id: 'e-mona',
        jobTitle: 'موظفة',
        accountStatus: 'active',
      }),
    );
    expect(r.role).toBe('customer');
    expect(r.mustChangePassword).toBe(false);
    expect(jwt.decode(r.token)).toMatchObject({
      sub: 'u-emp',
      employeeId: 'e-mona',
    });
  });

  it('F12a — a successful employee sign-in writes a user.login audit row with name + role', async () => {
    const u = userRow({
      id: 'u-emp',
      phone: '01000000200',
      fullName: 'منى عبد الله',
    });
    const { svc, audit } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([
        [
          'u-emp',
          empRow({ id: 'e-mona', userId: 'u-emp', jobTitle: 'موظفة استقبال' }),
        ],
      ]),
    );
    await svc.login({ phone: '01000000200', password: PW });
    expect(audit.save).toHaveBeenCalledTimes(1);
    const row = audit.save.mock.calls[0][0] as Record<string, unknown>;
    expect(row).toMatchObject({
      action: 'user.login',
      actorId: 'u-emp',
      actorName: 'منى عبد الله',
      actorRole: 'موظفة استقبال',
      resourceType: 'user',
      resourceId: 'u-emp',
    });
    expect(row.details).toMatchObject({ method: 'phone' });
  });

  it('F12a — a FAILED sign-in writes no login row', async () => {
    const u = userRow({
      id: 'u-emp',
      phone: '01000000200',
      fullName: 'منى عبد الله',
    });
    const { svc, audit } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([
        [
          'u-emp',
          empRow({ id: 'e-mona', userId: 'u-emp', jobTitle: 'موظفة استقبال' }),
        ],
      ]),
    );
    await expect(
      svc.login({ phone: '01000000200', password: 'wrong' }),
    ).rejects.toThrow('رقم الموبايل أو كلمة المرور غير صحيحة');
    expect(audit.save).not.toHaveBeenCalled();
  });

  it('phone login: TERMINATED employee does NOT vouch — the activation gate still applies', async () => {
    const u = userRow({ id: 'u-term', phone: '01099990002' });
    const { svc } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([
        ['u-term', empRow({ userId: 'u-term', accountStatus: 'terminated' })],
      ]),
    );
    await expect(
      svc.login({ phone: '01099990002', password: PW }),
    ).rejects.toThrow('الحساب غير مفعّل');
  });

  it('phone login: SUSPENDED employee does NOT vouch either', async () => {
    const u = userRow({ id: 'u-susp', phone: '01099990003' });
    const { svc } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([
        ['u-susp', empRow({ userId: 'u-susp', accountStatus: 'suspended' })],
      ]),
    );
    await expect(
      svc.login({ phone: '01099990003', password: PW }),
    ).rejects.toThrow('الحساب غير مفعّل');
  });

  it('phone login: plain unverified customer is still rejected (gate unchanged)', async () => {
    const u = userRow({ id: 'u-cust', phone: '01099990004' });
    const { svc } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([['u-cust', null]]),
    );
    await expect(
      svc.login({ phone: '01099990004', password: PW }),
    ).rejects.toThrow('الحساب غير مفعّل');
  });

  it('phone login: terminated employee who is ALSO a vendor still signs in — as the vendor, employee:null', async () => {
    const u = userRow({
      id: 'u-term-v',
      phone: '01099990005',
      role: 'vendor',
      phoneVerified: true,
    });
    const { svc, jwt } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([
        [
          'u-term-v',
          empRow({ userId: 'u-term-v', accountStatus: 'terminated' }),
        ],
      ]),
      new Map([
        ['u-term-v', [{ id: 'v-1', status: 'approved', ownerId: 'u-term-v' }]],
      ]),
    );
    const r = await svc.login({ phone: '01099990005', password: PW });
    expect(r.employee).toBeNull();
    expect(r.role).toBe('vendor');
    expect(r.vendorId).toBe('v-1');
    expect(jwt.decode(r.token)).toMatchObject({
      employeeId: null,
      vendorId: 'v-1',
    });
  });

  it('email login: active employee with an unverified email signs in, binding carries the record', async () => {
    const u = userRow({
      id: 'u-emp2',
      phone: '01099990006',
      email: 'emp2@example.com',
    });
    const { svc } = makeService(
      new Map([[`email:${u.email as string}`, u]]),
      new Map([
        ['u-emp2', empRow({ id: 'e-2', userId: 'u-emp2', jobTitle: 'محاسب' })],
      ]),
    );
    const r = await svc.loginEmail({ email: 'emp2@example.com', password: PW });
    expect(r.employee).toEqual(
      expect.objectContaining({ id: 'e-2', jobTitle: 'محاسب' }),
    );
    expect(r.role).toBe('customer');
  });

  it('email login: plain unverified email user is still rejected (gate unchanged)', async () => {
    const u = userRow({
      id: 'u-mail',
      phone: '01099990007',
      email: 'plain@example.com',
    });
    const { svc } = makeService(
      new Map([[`email:${u.email as string}`, u]]),
      new Map([['u-mail', null]]),
    );
    await expect(
      svc.loginEmail({ email: 'plain@example.com', password: PW }),
    ).rejects.toThrow('الحساب غير مفعّل');
  });

  it('email login: owner `admin` alias is unchanged (role admin, no employee binding)', async () => {
    const admin = userRow({
      id: 'u-admin',
      phone: '01000000000',
      email: 'ahmed99220022@gmail.com',
      fullName: 'أحمد — مالك المنصة',
      role: 'admin',
      phoneVerified: true,
      emailVerified: true,
    });
    const { svc, jwt } = makeService(
      new Map([[`email:${admin.email as string}`, admin]]),
      // Even with an employees row linked to the owner (R36 decision 10),
      // the owner never gets an employee binding.
      new Map([['u-admin', empRow({ id: 'e-owner', userId: 'u-admin' })]]),
    );
    const r = await svc.loginEmail({ email: 'admin', password: PW });
    expect(r.role).toBe('admin');
    expect(r.employee).toBeNull();
    expect(jwt.decode(r.token)).toMatchObject({ employeeId: null });
  });

  it('sessionBinding: only an ACTIVE record binds (terminated/suspended -> null, owner -> null)', async () => {
    const active = userRow({ id: 'u-a', phone: '01099990010' });
    const term = userRow({ id: 'u-t', phone: '01099990011' });
    const susp = userRow({ id: 'u-s', phone: '01099990012' });
    const owner = userRow({ id: 'u-o', phone: '01099990013', role: 'admin' });
    const byId = new Map<string, Row>([
      ['u-a', active],
      ['u-t', term],
      ['u-s', susp],
      ['u-o', owner],
    ]);
    const { svc } = makeService(
      new Map(),
      new Map([
        ['u-a', empRow({ userId: 'u-a' })],
        ['u-t', empRow({ userId: 'u-t', accountStatus: 'terminated' })],
        ['u-s', empRow({ userId: 'u-s', accountStatus: 'suspended' })],
        ['u-o', empRow({ userId: 'u-o' })],
      ]),
    );
    // sessionBinding looks users up by id — wire the id lookup through the same map.
    const usersRepo = (svc as unknown as { users: { findOne: jest.Mock } })
      .users;
    usersRepo.findOne.mockImplementation(({ where }: { where: Row }) =>
      Promise.resolve(byId.get(where.id as string) ?? null),
    );
    expect((await svc.sessionBinding('u-a')).employee).toEqual(
      expect.objectContaining({ id: 'e-1' }),
    );
    expect((await svc.sessionBinding('u-t')).employee).toBeNull();
    expect((await svc.sessionBinding('u-s')).employee).toBeNull();
    expect((await svc.sessionBinding('u-o')).employee).toBeNull();
  });

  it('lockout: failures on an employee phone count under the phone key exactly like any login (5 -> 429)', async () => {
    const u = userRow({
      id: 'u-emp',
      phone: '01000000200',
      fullName: 'منى عبد الله',
    });
    const { svc } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([
        ['u-emp', empRow({ id: 'e-mona', userId: 'u-emp', jobTitle: 'موظفة' })],
      ]),
    );
    for (let i = 1; i <= 5; i++) {
      await expect(
        svc.login({ phone: '01000000200', password: 'wrong' }),
      ).rejects.toThrow('رقم الموبايل أو كلمة المرور غير صحيحة');
    }
    await expect(
      svc.login({ phone: '01000000200', password: PW }),
    ).rejects.toThrow('محاولات دخول كثيرة جدًا');
  }, 30000); // 6 bcrypt.compare rounds; ~1s each on a loaded VM — exceeds the 5s default (audit-exec, 2026-12-08)
});
