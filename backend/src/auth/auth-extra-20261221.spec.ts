// Auth-extra adversarial fixes (2026-12-21): 2 P1 + 10 P2 from
// diarb-negm-adv-extra-auth-2026-12-21.md. Negative tests first:
// each assertion encodes the attack that must FAIL.
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { JwtService } from '@nestjs/jwt';
import { AuthService, hashOtpCode, otpCodeMatches } from './auth.module';
import { normalizeEgyptianPhone, canonicalLoginPhone } from '../common';
import { assertProductionConfig, isLowEntropySecret } from '../prod-env';

jest.setTimeout(60000);

const NAME = 'عميل اختبار تفعيل عام';
const PHONE = '01012345670';
type Row = Record<string, unknown>;

function memRepo(rows: Row[] = []) {
  const match = (r: Row, where: Row) =>
    Object.entries(where ?? {}).every(([k, v]) => {
      if (v && typeof v === 'object' && '_type' in (v as Row)) {
        const op = v as { _type: string; _value?: unknown };
        if (op._type === 'isNull') return r[k] == null;
        if (op._type === 'not') return r[k] !== op._value;
        if (op._type === 'lessThan')
          return (
            new Date(r[k] as string).getTime() <
            new Date(op._value as string).getTime()
          );
        if (op._type === 'moreThan')
          return (
            new Date(r[k] as string).getTime() >
            new Date(op._value as string).getTime()
          );
      }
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
          hits = [...hits].sort(
            (a, b) =>
              new Date(b.createdAt as string).getTime() -
              new Date(a.createdAt as string).getTime(),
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
      id: crypto.randomUUID(),
      createdAt: new Date(),
      attempts: 0,
      graceRedemptions: 0,
      tokenVersion: 0,
      status: 'active',
      ...x,
    })),
    save: jest.fn((x: Row) => {
      if (!x.id) x.id = crypto.randomUUID();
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
          for (const [k, v] of Object.entries(patch))
            r[k] = typeof v === 'function' ? Number(r[k] ?? 0) + 1 : v;
          affected++;
        }
      return Promise.resolve({ affected });
    }),
    increment: jest.fn((where: Row, field: string, by: number) => {
      let affected = 0;
      for (const r of rows)
        if (match(r, where)) {
          r[field] = Number(r[field] ?? 0) + by;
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
  };
}

function makeAuth(users: Row[] = [], otps: Row[] = []) {
  const sent: Array<{ email: string; code: string }> = [];
  const usersRepo = memRepo(users);
  const otpsRepo = memRepo(otps);
  const sessions = memRepo();
  const refreshTokens = memRepo();
  const notifications = memRepo();
  const logoutNonces = memRepo();
  const phoneClaims = memRepo();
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
    new JwtService({ secret: 'auth-extra-test-secret' }),
    {
      sendActivationCode: jest.fn((email: string, code: string) => {
        sent.push({ email, code });
        return Promise.resolve();
      }),
    } as never,
    memRepo() as never,
    sessions as never,
    refreshTokens as never,
    notifications as never,
    undefined,
    logoutNonces as never,
    undefined,
    undefined,
    undefined,
    phoneClaims as never,
  );
  return {
    svc,
    usersRepo,
    otpsRepo,
    sessions,
    refreshTokens,
    notifications,
    logoutNonces,
    phoneClaims,
    sent,
  };
}

const baseUser = (extra: Row = {}): Row => ({
  id: 'u1',
  email: 'owner@example.test',
  phone: PHONE,
  fullName: NAME,
  role: 'customer',
  status: 'active',
  emailVerified: true,
  phoneVerified: false,
  tokenVersion: 0,
  mustChangePassword: false,
  passwordHash: bcrypt.hashSync('OwnerPass2026!', 4),
  ...extra,
});
const WEB = {
  ip: '1.2.3.4',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120',
  client: 'web',
};

describe('P1-1 phone claim: email proof never detaches an email-verified holder', () => {
  it('claimant verifying his own email opens a claim; holder keeps number and is notified', async () => {
    const holder = baseUser({ id: 'holder' });
    const w = makeAuth([holder]);
    await w.svc.registerEmail({
      fullName: NAME,
      email: 'attacker@example.test',
      password: 'AttackerPass2026!',
      phone: PHONE,
    });
    expect(holder.phone).toBe(PHONE);
    const res = (await w.svc.verifyEmail(
      'attacker@example.test',
      w.sent[w.sent.length - 1].code,
      'AttackerPass2026!',
    )) as Row;
    // Attack fails: number NOT moved, claim pending instead.
    expect(holder.phone).toBe(PHONE);
    expect(res.phone ?? null).toBeNull();
    expect(res.phoneClaimPending).toBe(true);
    expect(w.phoneClaims.rows).toHaveLength(1);
    expect(w.phoneClaims.rows[0].status).toBe('pending');
    const deadline = new Date(
      w.phoneClaims.rows[0].objectionDeadline as string,
    ).getTime();
    expect(deadline - Date.now()).toBeGreaterThan(6 * 24 * 3600 * 1000);
    // Holder notified (claim attempt + formal claim).
    expect(w.notifications.rows.some((n) => n.userId === 'holder')).toBe(true);
  });

  it('holder objection kills the claim; number stays', async () => {
    const holder = baseUser({ id: 'holder' });
    const claimant = baseUser({
      id: 'claimant',
      email: 'c@example.test',
      phone: null,
    });
    const w = makeAuth([holder, claimant]);
    const claim = await w.svc.openPhoneClaim(PHONE, 'claimant', 'activated');
    expect(claim?.status).toBe('pending');
    await w.svc.objectPhoneClaim('holder');
    expect(w.phoneClaims.rows[0].status).toBe('objected');
    expect(holder.phone).toBe(PHONE);
    // Finalise after objection does nothing.
    const r = await w.svc.finalizePhoneClaim('claimant');
    expect(r).toBeNull();
    expect(holder.phone).toBe(PHONE);
    expect(claimant.phone ?? null).toBeNull();
  });

  it('after the objection period with no objection, finalise transfers and notifies both', async () => {
    const holder = baseUser({ id: 'holder' });
    const claimant = baseUser({
      id: 'claimant',
      email: 'c@example.test',
      phone: null,
    });
    const w = makeAuth([holder, claimant]);
    await w.svc.openPhoneClaim(PHONE, 'claimant', 'activated');
    // Before deadline: no transfer.
    let r = await w.svc.finalizePhoneClaim('claimant');
    expect(r?.status).toBe('pending');
    expect(holder.phone).toBe(PHONE);
    w.phoneClaims.rows[0].objectionDeadline = new Date(Date.now() - 1000);
    r = await w.svc.finalizePhoneClaim('claimant');
    expect(r?.status).toBe('approved');
    expect(holder.phone ?? null).toBeNull();
    expect(claimant.phone).toBe(PHONE);
    expect(w.notifications.rows.some((n) => n.userId === 'holder')).toBe(true);
    expect(w.notifications.rows.some((n) => n.userId === 'claimant')).toBe(
      true,
    );
  });

  it('updateMe against a soft holder opens a claim instead of detaching', async () => {
    const holder = baseUser({ id: 'holder' });
    const claimant = baseUser({
      id: 'claimant',
      email: 'c@example.test',
      phone: null,
    });
    const w = makeAuth([holder, claimant]);
    const res = (await w.svc.updateMe('claimant', { phone: PHONE })) as Row;
    expect(holder.phone).toBe(PHONE);
    expect(res.phoneClaimPending).toBe(true);
    expect(res.phone ?? null).toBeNull();
  });

  it('fully unproven squatter detached only AFTER registrant verifies email (adv5)', async () => {
    const squatter = baseUser({
      id: 'squatter',
      email: 'sq@example.test',
      emailVerified: false,
    });
    const w = makeAuth([squatter]);
    await w.svc.registerEmail({
      fullName: NAME,
      email: 'real@example.test',
      password: 'RealPass2026!x',
      phone: PHONE,
    });
    // Adv5 P1-3: an unverified registrant detaches nobody yet.
    expect(squatter.phone).toBe(PHONE);
    await w.svc.verifyEmail(
      'real@example.test',
      w.sent[w.sent.length - 1].code,
      'RealPass2026!x',
    );
    expect(squatter.phone ?? null).toBeNull();
    expect(w.notifications.rows.some((n) => n.userId === 'squatter')).toBe(
      true,
    );
  });
});

describe('P1-2 OTP daily caps', () => {
  it('password_reset: 5 codes/day hard cap (was 120/day)', async () => {
    const u = baseUser({ id: 'victim' });
    const rows: Row[] = Array.from({ length: 5 }, (_, i) => ({
      id: `otp-${i}`,
      email: 'owner@example.test',
      purpose: 'password_reset',
      codeHash: 'hmac:v1:x',
      attempts: 0,
      usedAt: new Date(),
      expiresAt: new Date(Date.now() - 3600 * 1000),
      createdAt: new Date(Date.now() - (2 + i) * 3600 * 1000),
    }));
    const w = makeAuth([u], rows);
    // Adv5 P2-6: DB daily cap no longer observable (ghost would not
    // hit it) — generic response, but no code is sent past the cap.
    const r = await w.svc.forgotPassword('owner@example.test');
    expect(r.sent).toBe(true);
    expect(w.sent).toHaveLength(0);
  });

  it('activation: 10 codes/day hard cap', async () => {
    const u = baseUser({ id: 'unact', emailVerified: false });
    const rows: Row[] = Array.from({ length: 10 }, (_, i) => ({
      id: `otp-${i}`,
      email: 'owner@example.test',
      purpose: 'activation',
      codeHash: 'hmac:v1:x',
      attempts: 0,
      usedAt: new Date(),
      expiresAt: new Date(Date.now() - 3600 * 1000),
      createdAt: new Date(Date.now() - (2 + i) * 3600 * 1000),
    }));
    const w = makeAuth([u], rows);
    const r = await w.svc.resendEmailCode('owner@example.test');
    expect(r.sent).toBe(true);
    expect(w.sent).toHaveLength(0);
  });

  it('inbox daily cap counts plus/dot aliases together', async () => {
    const w = makeAuth();
    const svc = w.svc as unknown as {
      assertInboxFloodCap: (e: string) => Promise<void>;
      limiter: { clear: (k: string) => Promise<void> };
    };
    for (let i = 0; i < 10; i++) {
      await svc.assertInboxFloodCap(`victim+${i}@gmail.com`);
      await svc.limiter.clear('inbox-recent:victim@gmail.com');
      await svc.limiter.clear('inbox-hour:victim@gmail.com');
    }
    await expect(
      svc.assertInboxFloodCap('v.i.c.t.i.m@googlemail.com'),
    ).rejects.toThrow(/أكواد كتير النهاردة/);
  });
});

describe('P2-1 unified per-account login budget', () => {
  it('phone+email failures share one global cap; correct password still passes it', async () => {
    const u = baseUser({ id: 'victim' });
    const w = makeAuth([u]);
    // 20 failures alternating identifiers, each from a fresh IP.
    for (let i = 0; i < 20; i++) {
      const ip = `10.0.0.${i + 1}`;
      const attempt =
        i % 2 === 0
          ? w.svc.login(
              { phone: PHONE, password: 'WrongPass2026!' },
              { ...WEB, ip },
            )
          : w.svc.loginEmail(
              { email: 'owner@example.test', password: 'WrongPass2026!' },
              { ...WEB, ip },
            );
      await expect(attempt).rejects.toThrow();
    }
    // Global cap exhausted: wrong password -> 429...
    await expect(
      w.svc.loginEmail(
        { email: 'owner@example.test', password: 'WrongPass2026!' },
        { ...WEB, ip: '10.9.9.9' },
      ),
    ).rejects.toMatchObject({ status: 429 });
    // ...but the owner with the correct password is NOT locked out.
    const ok = (await w.svc.login(
      { phone: PHONE, password: 'OwnerPass2026!' },
      { ...WEB, ip: '10.9.9.8' },
    )) as Row;
    expect(ok.token).toBeTruthy();
  });

  it('per-IP budget still locks that IP after 5 failures', async () => {
    const u = baseUser({ id: 'victim' });
    const w = makeAuth([u]);
    for (let i = 0; i < 5; i++) {
      await expect(
        w.svc.loginEmail(
          { email: 'owner@example.test', password: 'WrongPass2026!' },
          WEB,
        ),
      ).rejects.toThrow();
    }
    await expect(
      w.svc.loginEmail(
        { email: 'owner@example.test', password: 'OwnerPass2026!' },
        WEB,
      ),
    ).rejects.toMatchObject({ status: 429 });
  });
});

describe('P2-2/P2-4/P2-9 refresh grace family cap, logout-device, IP risk', () => {
  it('grace branches are capped per session family (no tree multiplication)', async () => {
    const u = baseUser({ id: 'u1' });
    const w = makeAuth([u]);
    const login = (await w.svc.loginEmail(
      { email: 'owner@example.test', password: 'OwnerPass2026!' },
      WEB,
    )) as Row;
    const t0 = login.refreshToken as string;
    const r1 = (await w.svc.refresh(t0, WEB, 'cookie')) as Row;
    expect(r1.refreshToken).toBeTruthy();
    // Grace redemptions of the rotated token: 3 allowed...
    for (let i = 0; i < 3; i++) {
      const g = (await w.svc.refresh(t0, WEB, 'cookie')) as Row;
      expect(g.refreshToken).toBeTruthy();
    }
    // ...the 4th (family cap) fails instead of forking further.
    await expect(w.svc.refresh(t0, WEB, 'cookie')).rejects.toThrow();
  });

  it('logout-device accepts only the live generation', async () => {
    const u = baseUser({ id: 'u1' });
    const w = makeAuth([u]);
    const login = (await w.svc.loginEmail(
      { email: 'owner@example.test', password: 'OwnerPass2026!' },
      WEB,
    )) as Row;
    const t0 = login.refreshToken as string;
    const r1 = (await w.svc.refresh(t0, WEB, 'cookie')) as Row;
    // Rotated (old) token must NOT revoke the current session.
    const old = await w.svc.logoutDevice(
      t0,
      'cookie',
      login.sessionId as string,
    );
    expect(old.revoked).toBe(false);
    expect(w.sessions.rows[0].revokedAt ?? null).toBeNull();
    // Live token revokes.
    const live = await w.svc.logoutDevice(
      r1.refreshToken as string,
      'cookie',
      login.sessionId as string,
    );
    expect(live.revoked).toBe(true);
  });

  it('refresh from a new network bucket flags step-up (IP risk)', async () => {
    const u = baseUser({ id: 'u1' });
    const w = makeAuth([u]);
    const login = (await w.svc.loginEmail(
      { email: 'owner@example.test', password: 'OwnerPass2026!' },
      WEB,
    )) as Row;
    const r = (await w.svc.refresh(
      login.refreshToken as string,
      { ...WEB, ip: '9.9.9.9' },
      'cookie',
    )) as Row;
    expect(r.stepUpRequired).toBe(true);
    expect(w.sessions.rows[0].riskReason).toBe('network-change');
  });

  it('main.ts auth flood cap covers /refresh and /logout-device', () => {
    const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    const block = main.slice(main.indexOf('AUTH_SENSITIVE'));
    expect(block).toContain("'/refresh'");
    expect(block).toContain("'/logout-device'");
  });
});

describe('P2-3 bounded growth: pruning + session cap', () => {
  it('prune deletes used refresh generations >7d and stale nonces, keeps latest per session', async () => {
    const u = baseUser({ id: 'u1' });
    const w = makeAuth([u]);
    const now = Date.now();
    const day = 24 * 3600 * 1000;
    w.refreshTokens.rows.push(
      {
        id: 't-used-old',
        sessionId: 's1',
        userId: 'u1',
        expiresAt: new Date(now + 30 * day),
        usedAt: new Date(now - 8 * day),
      },
      {
        id: 't-live',
        sessionId: 's1',
        userId: 'u1',
        expiresAt: new Date(now + 30 * day),
        usedAt: null,
      },
    );
    w.logoutNonces.rows.push(
      {
        id: 'n-revoked-old',
        userId: 'u1',
        sessionId: 's1',
        revokedAt: new Date(now - 8 * day),
        createdAt: new Date(now - 9 * day),
      },
      {
        id: 'n-stale',
        userId: 'u1',
        sessionId: 's1',
        revokedAt: null,
        createdAt: new Date(now - 2 * day),
      },
      {
        id: 'n-latest',
        userId: 'u1',
        sessionId: 's1',
        revokedAt: null,
        createdAt: new Date(now - 3600 * 1000),
      },
    );
    await w.svc.pruneExpiredSessions(new Date(now));
    expect(w.refreshTokens.rows.map((r) => r.id)).toEqual(['t-live']);
    expect(w.logoutNonces.rows.map((r) => r.id)).toEqual(['n-latest']);
  });

  it('live sessions per user are capped (oldest idle revoked)', async () => {
    const u = baseUser({ id: 'u1' });
    const w = makeAuth([u]);
    const now = Date.now();
    for (let i = 0; i < 20; i++) {
      w.sessions.rows.push({
        id: `s-${i}`,
        userId: 'u1',
        familyId: `f-${i}`,
        client: 'web',
        fingerprintHash: 'x',
        ipHash: 'y',
        expiresAt: new Date(now + 86400000),
        lastUsedAt: new Date(now - (20 - i) * 3600 * 1000),
        createdAt: new Date(now - (20 - i) * 3600 * 1000),
        revokedAt: null,
        tokenVersion: 0,
      });
    }
    await w.svc.loginEmail(
      { email: 'owner@example.test', password: 'OwnerPass2026!' },
      WEB,
    );
    const live = w.sessions.rows.filter((r) => !r.revokedAt);
    expect(live).toHaveLength(20);
    expect(w.sessions.rows.find((r) => r.id === 's-0')?.revokedAt).toBeTruthy();
  });
});

describe('P2-5/P2-6 same-password rejection + conditional tokenVersion', () => {
  it('changePassword to the same password is rejected and keeps mustChangePassword', async () => {
    const u = baseUser({ id: 'u1', mustChangePassword: true });
    const w = makeAuth([u]);
    await expect(
      w.svc.changePassword('u1', {
        currentPassword: 'OwnerPass2026!',
        newPassword: 'OwnerPass2026!',
      }),
    ).rejects.toThrow(/مختلفة/);
    expect(u.mustChangePassword).toBe(true);
  });

  it('resetPassword to the same password is rejected without burning the code', async () => {
    const u = baseUser({ id: 'u1', mustChangePassword: true });
    const otp: Row = {
      id: 'otp-1',
      email: 'owner@example.test',
      purpose: 'password_reset',
      codeHash: hashOtpCode('123456', 'password_reset', 'owner@example.test'),
      attempts: 0,
      usedAt: null,
      expiresAt: new Date(Date.now() + 600000),
      createdAt: new Date(),
    };
    const w = makeAuth([u], [otp]);
    await expect(
      w.svc.resetPassword('owner@example.test', '123456', 'OwnerPass2026!'),
    ).rejects.toThrow(/مختلفة/);
    expect(otp.usedAt ?? null).toBeNull();
    expect(u.mustChangePassword).toBe(true);
  });

  it('changePassword writes via conditional tokenVersion update (no stale save)', async () => {
    const u = baseUser({ id: 'u1', tokenVersion: 3 });
    const w = makeAuth([u]);
    await w.svc.changePassword(
      'u1',
      { currentPassword: 'OwnerPass2026!', newPassword: 'NewPass2026!x' },
      null,
      WEB,
    );
    expect(u.tokenVersion).toBe(4);
    const calls = (w.usersRepo.update as jest.Mock).mock.calls as Row[][];
    expect(
      calls.some(
        ([where, patch]) =>
          where.tokenVersion === 3 && patch.tokenVersion === 4,
      ),
    ).toBe(true);
  });
});

describe('P2-7 enumeration timing pad', () => {
  it('ghost and real forgot-password both wait the uniform floor', async () => {
    process.env.AUTH_ENUM_PAD_MS = '250';
    try {
      const u = baseUser({ id: 'u1' });
      const w = makeAuth([u]);
      let t = Date.now();
      await w.svc.forgotPassword('ghost@example.test');
      expect(Date.now() - t).toBeGreaterThanOrEqual(200);
      t = Date.now();
      await w.svc.forgotPassword('owner@example.test');
      expect(Date.now() - t).toBeGreaterThanOrEqual(200);
    } finally {
      delete process.env.AUTH_ENUM_PAD_MS;
    }
  });
});

describe('P2-8 OTP HMAC storage', () => {
  it('hash is HMAC, bound to purpose+identifier; legacy bcrypt still verifies', async () => {
    const h = hashOtpCode('123456', 'activation', 'a@example.test');
    expect(h.startsWith('hmac:v1:')).toBe(true);
    expect(
      await otpCodeMatches('123456', h, 'activation', 'a@example.test'),
    ).toBe(true);
    expect(
      await otpCodeMatches('123456', h, 'activation', 'b@example.test'),
    ).toBe(false);
    expect(
      await otpCodeMatches('654321', h, 'activation', 'a@example.test'),
    ).toBe(false);
    const legacy = await bcrypt.hash('123456', 4);
    expect(
      await otpCodeMatches('123456', legacy, 'activation', 'a@example.test'),
    ).toBe(true);
  });

  it('issued email codes are stored as HMAC, never bcrypt/plaintext', async () => {
    const w = makeAuth();
    await w.svc.registerEmail({
      fullName: NAME,
      email: 'new@example.test',
      password: 'NewPass2026!x',
      phone: '01012345671',
    });
    const row = w.otpsRepo.rows[w.otpsRepo.rows.length - 1];
    expect(String(row.codeHash).startsWith('hmac:v1:')).toBe(true);
    expect(String(row.codeHash)).not.toContain(w.sent[0].code);
  });
});

describe('P2-10 phone normalisation + JWT entropy', () => {
  it('Arabic-Indic digits and +20 fold to the canonical form everywhere', () => {
    expect(normalizeEgyptianPhone('٠١٠١٢٣٤٥٦٧٠')).toBe(PHONE);
    expect(normalizeEgyptianPhone('+201012345670')).toBe(PHONE);
    expect(normalizeEgyptianPhone('00201012345670')).toBe(PHONE);
    expect(canonicalLoginPhone('٠١٠ ١٢٣٤ ٥٦٧٠')).toBe(PHONE);
  });

  it('verifyPhoneOtp accepts Arabic-digit phone and code', async () => {
    const u = baseUser({
      id: 'u1',
      emailVerified: false,
      phoneVerified: false,
    });
    const otp: Row = {
      id: 'otp-1',
      phone: PHONE,
      purpose: 'activation',
      codeHash: hashOtpCode('123456', 'activation', PHONE),
      attempts: 0,
      usedAt: null,
      expiresAt: new Date(Date.now() + 600000),
      createdAt: new Date(),
    };
    const w = makeAuth([u], [otp]);
    const res = (await w.svc.verifyPhoneOtp(
      '٠١٠١٢٣٤٥٦٧٠',
      '١٢٣٤٥٦',
      'OwnerPass2026!',
      WEB,
    )) as Row;
    expect(res.token).toBeTruthy();
    expect(u.phoneVerified).toBe(true);
  });

  it('low-entropy JWT secrets are refused in production config', () => {
    expect(isLowEntropySecret('a'.repeat(48))).toBe(true);
    expect(isLowEntropySecret('abcd'.repeat(12))).toBe(true);
    expect(
      isLowEntropySecret('kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8oP4q'),
    ).toBe(false);
    expect(() =>
      assertProductionConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'a'.repeat(48),
        DATABASE_URL: 'postgres://u:p@db.example.com:5432/db',
        MAIL_HOST: 'smtp.example.com',
      }),
    ).toThrow(/low-entropy/);
  });
});
