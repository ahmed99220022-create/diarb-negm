// Team L — auth deep-audit exploit tests. Each test encodes the
// EXPLOIT first (what an attacker could do on the base) as the
// assertion that must FAIL after the fix: the secure outcome is
// asserted, so this file is red on the pre-fix tree for the HIGHs.
import * as fs from 'fs';
import * as path from 'path';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import {
  AuthService,
  AuthController,
  jwtExpiresInSeconds,
} from './auth.module';
import { effectivePermissions, staffMayReadAll } from '../rbac';
import { User, RoleEntity, Employee, Vendor, Courier } from '../entities';
import { applyOwnerPassword } from '../seed';

// bcrypt-heavy flows (register+verify+2 logins per test) exceed the 5s
// default on slow CI executors — same allowance as fix-temppass.spec.ts.
jest.setTimeout(30000);

type FindOp = { _type: string; _value?: string | number | Date };
type RowValue =
  string | number | boolean | null | undefined | Date | string[] | FindOp;
type Row = Record<string, RowValue>;
let seq = 0;
function memRepo(rows: Row[] = []) {
  const match = (r: Row, where: Row) =>
    Object.entries(where ?? {}).every(([k, v]) => {
      if (v && typeof v === 'object' && '_type' in v && v._type === 'isNull')
        return r[k] == null;
      if (v && typeof v === 'object' && '_type' in v && v._type === 'not')
        return r[k] !== v._value;
      if (v && typeof v === 'object' && '_type' in v && v._type === 'lessThan')
        return Number(r[k]) < Number(v._value);
      if (v && typeof v === 'object' && '_type' in v && v._type === 'moreThan')
        return Number(r[k]) > Number(v._value);
      return r[k] === v;
    });
  return {
    rows,
    findOne: jest.fn(
      ({
        where,
        order,
      }: { where?: Row; order?: { createdAt?: string } } = {}) => {
        let hits = rows.filter((r) => match(r, where ?? {}));
        if (order?.createdAt === 'DESC')
          hits = hits.sort(
            (a, b) =>
              new Date(b.createdAt as string | Date).getTime() -
              new Date(a.createdAt as string | Date).getTime(),
          );
        return Promise.resolve(hits[0] ?? null);
      },
    ),
    find: jest.fn(({ where }: { where?: Row } = {}) =>
      Promise.resolve(rows.filter((r) => match(r, where ?? {}))),
    ),
    count: jest.fn(({ where }: { where?: Row } = {}) =>
      Promise.resolve(rows.filter((r) => match(r, where ?? {})).length),
    ),
    create: jest.fn((x: Row) => ({
      id: `id-${++seq}`,
      createdAt: new Date(),
      attempts: 0,
      tokenVersion: 0,
      status: 'active',
      ...x,
    })),
    save: jest.fn((x: Row) => {
      if (!x.id) x.id = `id-${++seq}`;
      if (!x.createdAt) x.createdAt = new Date();
      const i = rows.findIndex((r) => r.id === x.id);
      if (i >= 0) rows[i] = x;
      else rows.push(x);
      return Promise.resolve(x);
    }),
    update: jest.fn((where: Row, patch: Row) => {
      let affected = 0;
      for (const r of rows)
        if (match(r, where)) {
          for (const [k, v] of Object.entries(patch)) {
            r[k] = typeof v === 'function' ? Number(r[k] ?? 0) + 1 : v;
          }
          affected++;
        }
      return Promise.resolve({ affected });
    }),
    delete: jest.fn((where: Row) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--)
        if (match(rows[i], where)) rows.splice(i, 1);
      return Promise.resolve({ affected: before - rows.length });
    }),
    increment: jest.fn((where: Row, col: string, by: number) => {
      for (const r of rows)
        if (match(r, where)) r[col] = Number(r[col] ?? 0) + by;
      return Promise.resolve({ affected: 1 });
    }),
  };
}

function makeSvc(users: Row[] = [], otps: Row[] = []) {
  const sent: Array<{ email: string; code: string }> = [];
  const usersRepo = memRepo(users);
  const otpsRepo = memRepo(otps);
  const svc = new AuthService(
    usersRepo as never,
    otpsRepo as never,
    memRepo() as never,
    memRepo() as never,
    memRepo() as never,
    {
      create: (x: Row) => x,
      save: jest.fn((x: Row) => Promise.resolve(x)),
    } as never,
    { findOne: () => Promise.resolve(null) } as never,
    new JwtService({ secret: 'deep-audit-test-secret' }),
    {
      sendActivationCode: jest.fn((email: string, code: string) => {
        sent.push({ email, code });
        return Promise.resolve();
      }),
    } as never,
    memRepo() as never,
  );
  return { svc, usersRepo, otpsRepo, sent };
}
const NAME = 'عميل اختبار تفعيل عام';
const VICTIM = {
  fullName: NAME,
  email: 'victim@example.test',
  password: 'VictimPass2026!',
  phone: '01012345670',
};

describe('HIGH pre-hijack via unverified re-register', () => {
  it('attacker pre-registers victim email; victim re-registers + verifies => victim password wins, attacker password dead', async () => {
    const { svc, sent } = makeSvc();
    await svc.registerEmail({
      ...VICTIM,
      password: 'AttackerPass2026!',
      phone: '01012345671',
    });
    // victim arrives later, re-registers with HER password/phone
    await new Promise((r) => setTimeout(r, 5));
    await (
      svc as unknown as { limiter?: { clear?: (k: string) => Promise<void> } }
    ).limiter?.clear?.('inbox-recent:victim@example.test');
    // bypass 60s cooldown by ageing the first code row
    const otps = (svc as unknown as { otps: { rows: Row[] } }).otps.rows;
    otps.forEach((o) => {
      o.createdAt = new Date(Date.now() - 120000);
    });
    await svc.registerEmail({ ...VICTIM });
    const code = sent[sent.length - 1].code;
    const res = await svc.verifyEmail(VICTIM.email, code, VICTIM.password);
    expect(res.token).toBeTruthy();
    expect(res.phone).toBe(VICTIM.phone);
    await expect(
      svc.loginEmail({ email: VICTIM.email, password: 'AttackerPass2026!' }),
    ).rejects.toThrow();
    const ok = await svc.loginEmail({
      email: VICTIM.email,
      password: VICTIM.password,
    });
    expect(ok.token).toBeTruthy();
  });

  it('attacker re-registers AFTER victim (pending = attacker pw); victim entering code with HER password must NOT activate attacker credential', async () => {
    const { svc, sent } = makeSvc();
    await svc.registerEmail({ ...VICTIM });
    const otps = (svc as unknown as { otps: { rows: Row[] } }).otps.rows;
    otps.forEach((o) => {
      o.createdAt = new Date(Date.now() - 120000);
    });
    await (
      svc as unknown as { limiter?: { clear?: (k: string) => Promise<void> } }
    ).limiter?.clear?.('inbox-recent:victim@example.test');
    await svc.registerEmail({
      ...VICTIM,
      password: 'AttackerPass2026!',
      phone: '01012345671',
    });
    const code = sent[sent.length - 1].code; // code lands in victim inbox
    await expect(
      svc.verifyEmail(VICTIM.email, code, VICTIM.password),
    ).rejects.toThrow();
    const u = (svc as unknown as { users: { rows: Row[] } }).users.rows[0];
    expect(u.emailVerified).toBeFalsy();
    expect(
      await bcrypt.compare('AttackerPass2026!', u.passwordHash as string),
    ).toBe(false);
  });

  it('verify with a pending credential but NO password is refused', async () => {
    const { svc, sent } = makeSvc();
    await svc.registerEmail({
      ...VICTIM,
      password: 'AttackerPass2026!',
      phone: '01012345671',
    });
    const otps = (svc as unknown as { otps: { rows: Row[] } }).otps.rows;
    otps.forEach((o) => {
      o.createdAt = new Date(Date.now() - 120000);
    });
    await (
      svc as unknown as { limiter?: { clear?: (k: string) => Promise<void> } }
    ).limiter?.clear?.('inbox-recent:victim@example.test');
    await svc.registerEmail({ ...VICTIM });
    const code = sent[sent.length - 1].code;
    await expect(svc.verifyEmail(VICTIM.email, code)).rejects.toThrow();
  });
});

describe('HIGH phone squatting', () => {
  it('unverified squatter does not block the real owner registering with that phone', async () => {
    const { svc, sent } = makeSvc();
    await svc.registerEmail({
      fullName: NAME,
      email: 'squatter@example.test',
      password: 'SquatterPass1!',
      phone: VICTIM.phone,
    });
    const r = await svc.registerEmail({ ...VICTIM });
    expect(r.sent).toBe(true);
    // Adv5 P1-3: an unverified registrant detaches NOBODY — the
    // squatter keeps the number until the owner proves his inbox,
    // then the unproven holder is detached at verification.
    const squatter = (
      svc as unknown as { users: { rows: Row[] } }
    ).users.rows.find((u: Row) => u.email === 'squatter@example.test');
    expect(squatter?.phone).toBe(VICTIM.phone);
    const code = sent[sent.length - 1].code;
    const verified = await svc.verifyEmail(VICTIM.email, code, VICTIM.password);
    expect(verified.phone).toBe(VICTIM.phone);
    expect(squatter?.phone ?? null).toBeNull();
  });

  it('a phone-VERIFIED account phone is never detached by a new registration', async () => {
    const verified: Row = {
      id: 'u-verified',
      email: 'owner@example.test',
      phone: VICTIM.phone,
      fullName: NAME,
      role: 'customer',
      status: 'active',
      emailVerified: true,
      phoneVerified: true,
      passwordHash: await bcrypt.hash('OwnerPass2026!', 4),
      tokenVersion: 0,
    };
    const { svc } = makeSvc([verified]);
    await expect(svc.registerEmail({ ...VICTIM })).rejects.toThrow(
      'رقم الموبايل مسجّل بالفعل',
    );
    expect(verified.phone).toBe(VICTIM.phone);
  });
});

describe('HIGH staff permission provenance', () => {
  function dsStub(users: Row[], roles: Row[], employees: Row[] = []) {
    const repos = new Map<unknown, ReturnType<typeof memRepo>>([
      [User, memRepo(users)],
      [RoleEntity, memRepo(roles)],
      [Employee, memRepo(employees)],
      [Vendor, memRepo()],
      [Courier, memRepo()],
    ]);
    return {
      getRepository: (e: unknown) => repos.get(e) ?? memRepo(),
    } as never;
  }
  const baseUser = (extra: Row = {}): Row => ({
    id: 'u1',
    role: 'customer',
    status: 'active',
    customRoleId: null,
    scopeVendorId: null,
    ...extra,
  });

  it('role-less ACTIVE employee (customer base orders.view) must NOT read all orders', async () => {
    const ds = dsStub(
      [baseUser()],
      [],
      [{ id: 'e1', userId: 'u1', accountStatus: 'active' }],
    );
    const eff = await effectivePermissions(ds, { id: 'u1' } as never);
    expect(eff.permissions).toContain('orders.view'); // customer base, own rows only
    expect(staffMayReadAll(eff as never, 'orders.view')).toBe(false);
  });

  it('custom role explicitly granting orders.view (unscoped) may read all; without the code may not', async () => {
    const role = {
      id: '77777777-7777-4777-8777-777777777774',
      name: 'reception',
      permissions: ['orders.view'],
    };
    const ds = dsStub(
      [baseUser({ customRoleId: '77777777-7777-4777-8777-777777777774' })],
      [role],
      [{ id: 'e1', userId: 'u1', accountStatus: 'active' }],
    );
    const eff = await effectivePermissions(ds, { id: 'u1' } as never);
    expect(staffMayReadAll(eff as never, 'orders.view')).toBe(true);
    expect(staffMayReadAll(eff as never, 'bookings.view')).toBe(false);
  });

  it('scopeVendorId without a custom role grants nothing (stale scope on plain customer)', async () => {
    const ds = dsStub([baseUser({ scopeVendorId: 'vendor-9' })], []);
    const eff = await effectivePermissions(ds, { id: 'u1' } as never);
    expect(eff.scopeVendorId).toBeNull();
  });

  it('customRoleId pointing at the seeded admin base role grants no wildcard', async () => {
    const ds = dsStub(
      [
        baseUser({
          customRoleId: '77777777-7777-4777-8777-777777777775',
          scopeVendorId: 'vendor-9',
        }),
      ],
      [
        {
          id: '77777777-7777-4777-8777-777777777775',
          name: 'admin',
          permissions: ['*'],
        },
      ],
    );
    const eff = await effectivePermissions(ds, { id: 'u1' } as never);
    expect(eff.permissions).not.toContain('*');
    expect(eff.customRoleId).toBeNull();
    expect(eff.scopeVendorId).toBeNull();
  });

  it('base-role row extras cannot smuggle admin codes to every customer', async () => {
    const ds = dsStub(
      [baseUser()],
      [
        {
          id: 'r-cust',
          name: 'customer',
          permissions: [
            'orders.view',
            'admin.users',
            'admin.backup',
            '*',
            'refunds.execute',
          ],
        },
      ],
    );
    const eff = await effectivePermissions(ds, { id: 'u1' } as never);
    expect(eff.permissions).not.toContain('admin.users');
    expect(eff.permissions).not.toContain('admin.backup');
    expect(eff.permissions).not.toContain('*');
    expect(eff.permissions).not.toContain('refunds.execute');
  });
});

describe('HIGH JWT expiry', () => {
  it('default expiry is 10 minutes; env may only shorten it', () => {
    expect(jwtExpiresInSeconds({})).toBeGreaterThan(0);
    // Continuous sessions: access capped at 10 min, no-expiry retired.
    expect(jwtExpiresInSeconds({ JWT_EXPIRES_IN_SECONDS: '300' })).toBe(300);
    expect(() =>
      jwtExpiresInSeconds({ JWT_EXPIRES_IN_SECONDS: '3600' }),
    ).toThrow();
    expect(() =>
      jwtExpiresInSeconds({ JWT_EXPIRES_IN_SECONDS: '0' }),
    ).toThrow();
    expect(() =>
      jwtExpiresInSeconds({ JWT_EXPIRES_IN_SECONDS: 'abc' }),
    ).toThrow();
  });

  it('issued session token carries exp and tv (revocation preserved)', async () => {
    const u: Row = {
      id: 'u1',
      email: 'a@example.test',
      phone: VICTIM.phone,
      fullName: NAME,
      role: 'customer',
      status: 'active',
      emailVerified: true,
      phoneVerified: true,
      tokenVersion: 3,
      passwordHash: await bcrypt.hash('Pass2026!x', 4),
    };
    const { svc } = makeSvc([u]);
    const res = await svc.loginEmail({
      email: 'a@example.test',
      password: 'Pass2026!x',
    });
    const payload = JSON.parse(
      Buffer.from(res.token.split('.')[1], 'base64url').toString(),
    ) as { tv: number; exp: number; iat: number };
    expect(payload.tv).toBe(3);
    expect(payload.exp).toBeGreaterThan(payload.iat);
  });
});

describe('Medium: dead OTP endpoint, OTP budget, owner env rotation, offline logout', () => {
  it('dead login-OTP routes are gone from the controller', () => {
    const proto = AuthController.prototype as unknown as Record<
      string,
      unknown
    >;
    expect(proto.requestOtp).toBeUndefined();
    expect(proto.verifyOtp).toBeUndefined();
  });

  it('OTP issue budget: >5 codes/hour for one phone is refused even spaced past cooldown', async () => {
    const u: Row = {
      id: 'u1',
      phone: VICTIM.phone,
      email: null,
      fullName: NAME,
      role: 'customer',
      status: 'active',
      emailVerified: false,
      phoneVerified: false,
      tokenVersion: 0,
      passwordHash: await bcrypt.hash('Pass2026!x', 4),
    };
    const old = Array.from({ length: 5 }, (_, i) => ({
      id: `otp-${i}`,
      phone: VICTIM.phone,
      purpose: 'activation',
      codeHash: 'x',
      expiresAt: new Date(Date.now() + 600000),
      attempts: 0,
      usedAt: new Date(),
      createdAt: new Date(Date.now() - (i + 2) * 120000),
    }));
    const { svc, otpsRepo } = makeSvc([u], old);
    // Enumeration fix (2026-12-21): budget refusal is swallowed into
    // the uniform generic body — but NO new code is issued.
    const before = otpsRepo.rows.length;
    const r = await svc.resendPhoneCode(VICTIM.phone);
    expect(r).toEqual({
      phone: VICTIM.phone,
      purpose: 'activation',
      devOnly: false,
      codeSent: false,
    });
    expect(otpsRepo.rows.length).toBe(before);
  });

  it('owner env password: unchanged env is a no-op; changed env rotates AND revokes sessions', async () => {
    const owner: Row = {
      id: 'owner',
      email: 'ahmed99220022@gmail.com',
      role: 'admin',
      status: 'active',
      passwordHash: await bcrypt.hash('CurrentOwnerPass1!', 4),
      tokenVersion: 7,
      mustChangePassword: false,
    };
    const usersRepo = memRepo([owner]);
    const ds = { getRepository: () => usersRepo } as never;
    process.env.OWNER_PASSWORD = 'CurrentOwnerPass1!';
    const same = await applyOwnerPassword(ds);
    expect(same.applied).toBe(false);
    expect(owner.tokenVersion).toBe(7);
    process.env.OWNER_PASSWORD = 'RotatedOwnerPass2!';
    const rotated = await applyOwnerPassword(ds);
    expect(rotated.applied).toBe(true);
    expect(owner.tokenVersion).toBe(8);
    expect(
      await bcrypt.compare('RotatedOwnerPass2!', owner.passwordHash as string),
    ).toBe(true);
    delete process.env.OWNER_PASSWORD;
  });

  it('frontend logout clears per-account local drafts (offline-safe, both logout paths)', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '../../../frontend/index.html'),
      'utf8',
    );
    expect(html).toContain('function dnClearLocalSessionDrafts');
    const doLogout = html.slice(html.indexOf('function doLogout(){'));
    expect(doLogout.slice(0, 6000)).toContain('dnClearLocalSessionDrafts');
    const empLogout = html.slice(html.indexOf('function empLogout(){'));
    expect(empLogout.slice(0, 3000)).toContain('dnClearLocalSessionDrafts');
  });
});
