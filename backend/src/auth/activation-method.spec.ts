// Role-audit fix round (F27) — activationMethod: HOW an account was
// activated ('code' = 6-digit email/phone code flow, 'manual' = owner
// vouch, null = unknown). Unit-level: AuthService with stub
// repositories and a real JwtService (same pattern as
// unified-login.spec.ts — no DB, no HTTP).
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.module';

const CODE = '123456';
const CODE_HASH = bcrypt.hashSync(CODE, 10);

type Row = Record<string, unknown>;

function userRow(over: Row): Row {
  return {
    id: 'u-1', phone: '01099990001', email: 't@example.com', fullName: 'عميل اختبار',
    role: 'customer', passwordHash: bcrypt.hashSync('Pw123456', 10),
    emailVerified: false, phoneVerified: false, status: 'active',
    mustChangePassword: false, tokenVersion: 0, activationMethod: undefined,
    ...over,
  };
}

function otpRow(over: Row): Row {
  return {
    id: 'otp-1', email: 't@example.com', phone: null, purpose: 'activation',
    codeHash: CODE_HASH, usedAt: null, attempts: 0,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    ...over,
  };
}

function makeService(usersByKey: Map<string, Row>, otpsByKey: Map<string, Row>) {
  const saved: Row[] = [];
  const users = {
    findOne: jest.fn(async ({ where }: { where: Row }) => {
      if (where.email) return usersByKey.get(`email:${where.email as string}`) ?? null;
      if (where.phone) return usersByKey.get(`phone:${where.phone as string}`) ?? null;
      if (where.id) return [...usersByKey.values()].find((u) => u.id === where.id) ?? null;
      return null;
    }),
    save: jest.fn(async (u: Row) => { saved.push({ ...u }); return u; }),
  };
  const otps = {
    findOne: jest.fn(async ({ where }: { where: Row }) => {
      if (where.email) return otpsByKey.get(`email:${where.email as string}`) ?? null;
      if (where.phone) return otpsByKey.get(`phone:${where.phone as string}`) ?? null;
      return null;
    }),
    update: jest.fn(async () => ({ affected: 1 })),
    save: jest.fn(async (x: Row) => x),
  };
  const employees = { findOne: jest.fn(async () => null) };
  const vendors = { find: jest.fn(async () => []) };
  const couriers = { findOne: jest.fn(async () => null) };
  const audit = { create: jest.fn((x: unknown) => x), save: jest.fn(async (x: unknown) => x) };
  const roles = { findOne: jest.fn(async () => null) };
  const jwt = new JwtService({ secret: 'activation-method-test-secret' });
  const svc = new AuthService(
    users as never, otps as never, employees as never, vendors as never,
    couriers as never, audit as never, roles as never,
    jwt, { sendMail: jest.fn() } as never,
  );
  return { svc, saved, users };
}

describe('F27 — activationMethod recorded by the code flow', () => {
  it('verifyEmail records activationMethod "code" when unset', async () => {
    const u = userRow({});
    const { svc, saved } = makeService(
      new Map([[`email:${u.email as string}`, u]]),
      new Map([[`email:${u.email as string}`, otpRow({})]]),
    );
    await svc.verifyEmail('t@example.com', CODE);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ emailVerified: true, activationMethod: 'code' });
  });

  it('verifyEmail never overwrites an earlier owner vouch ("manual")', async () => {
    const u = userRow({ activationMethod: 'manual', emailVerified: true });
    const { svc, saved } = makeService(
      new Map([[`email:${u.email as string}`, u]]),
      new Map([[`email:${u.email as string}`, otpRow({})]]),
    );
    await svc.verifyEmail('t@example.com', CODE);
    expect(saved[0]).toMatchObject({ activationMethod: 'manual' });
  });

  it('verifyPhoneOtp records activationMethod "code" when unset', async () => {
    const u = userRow({ email: null });
    const { svc, saved } = makeService(
      new Map([[`phone:${u.phone as string}`, u]]),
      new Map([[`phone:${u.phone as string}`, otpRow({ email: null, phone: '01099990001' })]]),
    );
    await svc.verifyPhoneOtp('01099990001', CODE);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ phoneVerified: true, activationMethod: 'code' });
  });

  it('GET /auth/me exposes activationMethod (and null when unknown)', async () => {
    const coded = userRow({ activationMethod: 'code', emailVerified: true });
    const unknown = userRow({ id: 'u-2', email: 'u2@example.com', activationMethod: null });
    const { svc } = makeService(
      new Map([
        [`email:${coded.email as string}`, coded],
        [`email:${unknown.email as string}`, unknown],
      ]),
      new Map(),
    );
    const meCoded = await svc.me('u-1');
    expect(meCoded).toMatchObject({ activationMethod: 'code' });
    const meUnknown = await svc.me('u-2');
    expect(meUnknown).toMatchObject({ activationMethod: null });
  });
});
