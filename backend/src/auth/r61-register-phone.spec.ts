// R61 — registration phone requirement + order delivery phone (backend).
// Unit-level: no DB, no HTTP. The pure validators in common.ts are tested
// directly; AuthService.registerEmail / register / updateMe are tested
// with stub repositories (same pattern as logout.spec.ts).
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.module';
import {
  isEgyptianMobile,
  normalizeEgyptianPhone,
  realPhone,
  isNameScriptValid,
  LEGACY_PLACEHOLDER_PHONE,
} from '../common';

function stubRepo(extra: Record<string, unknown> = {}) {
  return {
    findOne: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: unknown) => Promise.resolve(x)),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    ...extra,
  };
}

function makeService(
  usersRepo: ReturnType<typeof stubRepo>,
  otpsRepo?: ReturnType<typeof stubRepo>,
) {
  const jwt = new JwtService({ secret: 'r61-test-secret' });
  const svc = new AuthService(
    usersRepo as never,
    (otpsRepo ?? stubRepo()) as never,
    stubRepo() as never,
    stubRepo() as never,
    stubRepo() as never,
    {
      create: (x: unknown) => x,
      save: jest.fn((x: unknown) => Promise.resolve(x)),
    } as never,
    { findOne: () => Promise.resolve(null) } as never,
    jwt,
    { sendActivationCode: jest.fn().mockResolvedValue(undefined) } as never,
  );
  return svc;
}

describe('R61 Egyptian mobile validation', () => {
  it.each(['01000000001', '01112345678', '01234567890', '01598765432'])(
    'accepts %s',
    (p) => expect(isEgyptianMobile(p)).toBe(true),
  );
  it.each([
    '0100000001', // 10 digits
    '010000000011', // 12 digits
    '01912345678', // 019 is not a mobile prefix
    '02012345678', // landline-looking
    '0101234567a', // letter
    '',
    null,
    undefined,
  ])('rejects %s', (p) => expect(isEgyptianMobile(p as string)).toBe(false));

  it('normalises pasted numbers (spaces/dashes) before validating', () => {
    expect(normalizeEgyptianPhone('0100 000 0001')).toBe('01000000001');
    expect(normalizeEgyptianPhone('0100-000-0001')).toBe('01000000001');
    expect(isEgyptianMobile('0100 000 0001')).toBe(true);
  });

  it('realPhone treats the legacy placeholder as missing', () => {
    expect(LEGACY_PLACEHOLDER_PHONE).toBe('01012345678');
    expect(realPhone('01012345678')).toBeNull();
    expect(realPhone(null)).toBeNull();
    expect(realPhone(undefined)).toBeNull();
    expect(realPhone('')).toBeNull();
    expect(realPhone('01000000001')).toBe('01000000001');
    expect(realPhone('0100 000 0001')).toBe('01000000001');
  });
});

describe('R61 full-name script rule', () => {
  it('accepts all-Arabic and all-Latin four-part names', () => {
    expect(isNameScriptValid('أحمد نجاح فرج عبد الله')).toBe(true);
    expect(isNameScriptValid('Ahmed Nagah Farag Abdallah')).toBe(true);
  });
  it('accepts a mixed-script name when each part is one script', () => {
    expect(isNameScriptValid('Ahmed نجاح فرج عبد الله')).toBe(true);
  });
  it.each([
    'عميل الجولة رقم 8', // digit part
    'مندوب اختبار عام G7', // digit inside a part
    'بائع اختبار عام S2-x', // digit + symbol
    'أحمد ٨ نجاح فرج', // Arabic-Indic digit
    'أحمد! نجاح فرج عبد', // symbol
    '',
    '   ',
  ])('rejects %s', (n) => expect(isNameScriptValid(n)).toBe(false));
});

describe('R61 registerEmail', () => {
  const base = {
    fullName: 'عميل اختبار تفعيل عام',
    email: 'r61-new@example.test',
    password: 'TestPass2026!',
    phone: '01000000001',
  };

  it('creates the account with the phone, still UNVERIFIED, no token', async () => {
    const users = stubRepo();
    const otps = stubRepo();
    users.findOne.mockResolvedValue(null);
    otps.findOne.mockResolvedValue(null); // no prior code → no resend cooldown
    const svc = makeService(users, otps);
    const r = await svc.registerEmail({ ...base });
    expect(users.create).toHaveBeenCalledWith(
      expect.objectContaining({
        phone: '01000000001',
        email: 'r61-new@example.test',
        emailVerified: false,
      }),
    );
    expect(r).toMatchObject({ sent: true, email: 'r61-new@example.test' });
    expect((r as Record<string, unknown>).token).toBeFalsy();
  });

  it('rejects a missing/invalid phone with a 400', async () => {
    const users = stubRepo();
    const svc = makeService(users);
    await expect(
      svc.registerEmail({ ...base, phone: '01912345678' }),
    ).rejects.toThrow('رقم الموبايل غير صحيح');
    await expect(svc.registerEmail({ ...base, phone: '' })).rejects.toThrow(
      'رقم الموبايل غير صحيح',
    );
    expect(users.create).not.toHaveBeenCalled();
  });

  it('rejects a phone already on another account (same message as the phone path)', async () => {
    const users = stubRepo();
    users.findOne.mockImplementation(
      ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          where.phone ? { id: 'other-user', phone: '01000000001' } : null,
        ),
    );
    const svc = makeService(users);
    await expect(svc.registerEmail({ ...base })).rejects.toThrow(
      'رقم الموبايل مسجّل بالفعل',
    );
  });

  it('rejects a name with digits/symbols with an Arabic 400', async () => {
    const users = stubRepo();
    const svc = makeService(users);
    await expect(
      svc.registerEmail({ ...base, fullName: 'عميل الجولة رقم 8' }),
    ).rejects.toThrow('حروف عربي أو إنجليزي');
    expect(users.create).not.toHaveBeenCalled();
  });

  it('keeps the 4-part rule', async () => {
    const users = stubRepo();
    const svc = makeService(users);
    await expect(
      svc.registerEmail({ ...base, fullName: 'أحمد نجاح فرج' }),
    ).rejects.toThrow('أربعة مقاطع');
  });

  it('re-issue branch binds phone as PENDING on the code, not on the account (Team L pre-hijack)', async () => {
    const users = stubRepo();
    const otps = stubRepo();
    const existing = {
      id: 'u1',
      email: 'r61-new@example.test',
      phone: null,
      emailVerified: false,
      fullName: base.fullName,
    };
    users.findOne.mockImplementation(
      ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(where.email ? existing : null),
    );
    otps.findOne.mockResolvedValue(null);
    const svc = makeService(users, otps);
    const r = await svc.registerEmail({ ...base });
    expect(r).toMatchObject({ sent: true });
    expect((r as Record<string, unknown>).reissued).toBeUndefined();
    // Nothing is written to the unverified account row; the phone
    // rides the code row as pending until verify-with-password.
    expect(existing.phone).toBeNull();
    expect(otps.create).toHaveBeenCalledWith(
      expect.objectContaining({ pendingPhone: '01000000001' }),
    );
  });
});

describe('W1 audit — register() phone path validates the number (D2)', () => {
  const base = {
    phone: '01000000001',
    password: 'TestPass2026!',
    fullName: 'عميل اختبار تفعيل عام',
  };

  it('rejects a non-Egyptian-mobile phone with an Arabic 400 (live: «12345» registered)', async () => {
    const users = stubRepo();
    const svc = makeService(users);
    await expect(svc.register({ ...base, phone: '12345' })).rejects.toThrow(
      'رقم الموبايل غير صحيح',
    );
    await expect(
      svc.register({ ...base, phone: '01912345678' }),
    ).rejects.toThrow('رقم الموبايل غير صحيح');
    await expect(svc.register({ ...base, phone: '' })).rejects.toThrow(
      'رقم الموبايل غير صحيح',
    );
    expect(users.create).not.toHaveBeenCalled();
  });

  // Second-pass live check (2026-12-12): register() skipped the R61
  // name-script rule — a script/digit name was stored verbatim via
  // POST /auth/register while register-email rejected it.
  it.each([
    'عميل الجولة رقم 8', // digit part
    '<script>alert(1)</script> أحمد نجاح فرج', // script tag part
    'أحمد! نجاح فرج عبد', // symbol
    'مندوب اختبار عام G7', // digit inside a part
  ])(
    'rejects a name with digits/symbols/script (%s) with an Arabic 400, like registerEmail',
    async (fullName) => {
      const users = stubRepo();
      const svc = makeService(users);
      await expect(svc.register({ ...base, fullName })).rejects.toThrow(
        'حروف عربي أو إنجليزي',
      );
      expect(users.create).not.toHaveBeenCalled();
    },
  );

  it('stores the normalised number for a valid phone', async () => {
    const users = stubRepo();
    users.findOne.mockResolvedValue(null);
    const svc = makeService(users);
    const r = await svc.register({ ...base, phone: '0100 000 0001' });
    expect(users.create).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '01000000001' }),
    );
    expect(r).toMatchObject({ phone: '01000000001', role: 'customer' });
  });
});

describe('W1 audit — phone activation code never leaks in production (D1)', () => {
  const prevEnv = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = prevEnv;
  });

  it('returns the code outside production (dev/test harness path)', async () => {
    process.env.NODE_ENV = 'test';
    const svc = makeService(stubRepo());
    const r = await svc.register({
      phone: '01000000001',
      password: 'TestPass2026!',
      fullName: 'عميل اختبار تفعيل عام',
    });
    expect((r as Record<string, unknown>).code).toMatch(/^\d{6}$/);
    expect(r).toMatchObject({ devOnly: true });
  });

  it('never returns the code when NODE_ENV is production', async () => {
    process.env.NODE_ENV = 'production';
    const svc = makeService(stubRepo());
    const r = await svc.register({
      phone: '01000000001',
      password: 'TestPass2026!',
      fullName: 'عميل اختبار تفعيل عام',
    });
    expect((r as Record<string, unknown>).code).toBeUndefined();
    expect(r).toMatchObject({ devOnly: false, codeSent: false });
  });
});

describe('R61 updateMe (PATCH /auth/me)', () => {
  function meSetup(selfPhone: string | null = null) {
    const users = stubRepo();
    const self = {
      id: 'u1',
      phone: selfPhone,
      fullName: 'عميل اختبار تفعيل عام',
      role: 'customer',
      status: 'active',
      emailVerified: true,
    };
    users.findOne.mockImplementation(
      ({ where }: { where: Record<string, unknown> }) => {
        if (where.id) return Promise.resolve(self);
        if (where.phone === '01000000004')
          return Promise.resolve({ id: 'courier-user', phone: '01000000004' });
        return Promise.resolve(null);
      },
    );
    const employees = stubRepo();
    const vendors = stubRepo();
    const couriers = stubRepo();
    const jwt = new JwtService({ secret: 'r61-test-secret' });
    const svc = new AuthService(
      users as never,
      stubRepo() as never,
      employees as never,
      vendors as never,
      couriers as never,
      {
        create: (x: unknown) => x,
        save: jest.fn((x: unknown) => Promise.resolve(x)),
      } as never,
      { findOne: () => Promise.resolve(null) } as never,
      jwt,
      { sendActivationCode: jest.fn() } as never,
    );
    return { svc, users, self };
  }

  it('adds a phone with a phone-only body (no fullName required)', async () => {
    const { svc, self } = meSetup(null);
    const r = await svc.updateMe('u1', { phone: '0100 000 0001' });
    expect(self.phone).toBe('01000000001');
    expect(r).toMatchObject({ phone: '01000000001' });
  });

  it('rejects a bad-format phone with an Arabic 400', async () => {
    const { svc } = meSetup(null);
    await expect(svc.updateMe('u1', { phone: '01912345678' })).rejects.toThrow(
      'رقم الموبايل غير صحيح',
    );
  });

  it('rejects a phone that belongs to another account with an Arabic 400', async () => {
    const { svc } = meSetup(null);
    await expect(svc.updateMe('u1', { phone: '01000000004' })).rejects.toThrow(
      'مسجّل بالفعل',
    );
  });

  it('re-saving your own number is fine, and fullName-only still works', async () => {
    const { svc, self } = meSetup('01000000001');
    const r = await svc.updateMe('u1', { phone: '01000000001' });
    expect(r).toMatchObject({ phone: '01000000001' });
    await svc.updateMe('u1', { fullName: 'عميل اختبار تفعيل عام' });
    expect(self.fullName).toBe('عميل اختبار تفعيل عام');
  });

  // F32 (profile-change rule — Ahmed 2026-12-07 18:14): changing the
  // phone of an account that already HAS one needs management
  // approval (WhatsApp 01091463109) — the API refuses it outright,
  // the frontend dialog only explains it. Adding a phone to a
  // phoneless legacy account (above) stays allowed.
  it('rejects changing an existing phone with a 403 naming WhatsApp 01091463109', async () => {
    const { svc, self } = meSetup('01000000001');
    await expect(svc.updateMe('u1', { phone: '01000000002' })).rejects.toThrow(
      '01091463109',
    );
    expect(self.phone).toBe('01000000001');
  });

  it('rejects changing a phone even when the new number is free and well-formed', async () => {
    const { svc, self } = meSetup('01000000001');
    await expect(svc.updateMe('u1', { phone: '01598765432' })).rejects.toThrow(
      'موافقة الإدارة',
    );
    expect(self.phone).toBe('01000000001');
  });

  it('still allows adding a phone when the account holds only the legacy placeholder', async () => {
    const { svc, self } = meSetup('01012345678');
    const r = await svc.updateMe('u1', { phone: '01000000003' });
    expect(self.phone).toBe('01000000003');
    expect(r).toMatchObject({ phone: '01000000003' });
  });
});
