// R64 (D27) — بوابة كلمة المرور لإعادة التعيين: نفس مسار
// الدخول — مقارنة bcrypt + عداد القفل المشترك (5 إخفاقات في
// 15 دقيقة لنفس المعرّف ثم 429؛ نجاح واحد يصفّر العداد).
// يبني AuthService بمستودع مستخدمين وهمي (لا قاعدة بيانات).
import * as bcrypt from 'bcrypt';
import { AuthService } from '../auth/auth.module';

jest.setTimeout(30000);

const HASH = bcrypt.hashSync('OwnerPass2026!', 10);
const ADMIN_ROW = {
  id: 'u-admin',
  role: 'admin',
  phone: '01000000000',
  passwordHash: HASH,
  fullName: 'المالك',
};

function makeAuth() {
  const users = {
    findOne: (): Promise<typeof ADMIN_ROW> => Promise.resolve(ADMIN_ROW),
  };
  return new AuthService(
    users as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('security finish-line — loginEmail alias, change-password limit, OTP cooldown', () => {
  const OWNER_HASH = bcrypt.hashSync('OwnerPass2026!', 10);
  const OWNER_EMAIL_ROW = {
    id: 'u-admin',
    role: 'admin',
    phone: '01000000000',
    email: 'ahmed99220022@gmail.com',
    passwordHash: OWNER_HASH,
    fullName: 'المالك',
    emailVerified: true,
    phoneVerified: true,
    status: 'active',
    tokenVersion: 0,
    mustChangePassword: false,
  };

  function makeFullAuth(otpLatest: { createdAt: Date } | null = null) {
    const users = {
      findOne: (): Promise<typeof OWNER_EMAIL_ROW> =>
        Promise.resolve({ ...OWNER_EMAIL_ROW }),
      save: (u: typeof OWNER_EMAIL_ROW): Promise<typeof OWNER_EMAIL_ROW> =>
        Promise.resolve(u),
      // Auth-extra P2-6: conditional field-scoped update.
      update: (): Promise<{ affected: number }> =>
        Promise.resolve({ affected: 1 }),
      increment: (): Promise<Record<string, never>> => Promise.resolve({}),
    };
    const otps = {
      findOne: (): Promise<{ createdAt: Date } | null> =>
        Promise.resolve(otpLatest),
      update: (): Promise<Record<string, never>> => Promise.resolve({}),
      save: <T>(x: T): Promise<T> => Promise.resolve(x),
      create: <T>(x: T): T => x,
    };
    const employees = {
      findOne: (): Promise<null> => Promise.resolve(null),
    };
    const vendors = {
      find: (): Promise<never[]> => Promise.resolve([]),
    };
    const couriers = {
      findOne: (): Promise<null> => Promise.resolve(null),
    };
    const audit = {
      save: <T>(x: T): Promise<T> => Promise.resolve(x),
      create: <T>(x: T): T => x,
    };
    const roles = { findOne: (): Promise<null> => Promise.resolve(null) };
    const jwt = { sign: () => 'tok' };
    return new AuthService(
      users as never,
      otps as never,
      employees as never,
      vendors as never,
      couriers as never,
      audit as never,
      roles as never,
      jwt as never,
      {} as never,
    );
  }

  it("loginEmail: failures via the 'admin' alias and via the real owner email share one budget", async () => {
    const auth = makeFullAuth();
    for (let i = 1; i <= 3; i++) {
      await expect(
        auth.loginEmail({ email: 'admin', password: `wrong-${i}` }),
      ).rejects.toThrow('البريد الإلكتروني أو كلمة المرور غير صحيحة');
    }
    for (let i = 4; i <= 5; i++) {
      await expect(
        auth.loginEmail({
          email: 'ahmed99220022@gmail.com',
          password: `wrong-${i}`,
        }),
      ).rejects.toThrow('البريد الإلكتروني أو كلمة المرور غير صحيحة');
    }
    await expect(
      auth.loginEmail({ email: 'admin', password: 'OwnerPass2026!' }),
    ).rejects.toThrow('محاولات دخول كثيرة جدًا');
    await expect(
      auth.loginEmail({
        email: 'ahmed99220022@gmail.com',
        password: 'OwnerPass2026!',
      }),
    ).rejects.toThrow('محاولات دخول كثيرة جدًا');
  });

  it('changePassword: 5 wrong current passwords lock the user out; success clears the count', async () => {
    const auth = makeFullAuth();
    for (let i = 1; i <= 5; i++) {
      await expect(
        auth.changePassword('u-admin', {
          currentPassword: `wrong-${i}`,
          newPassword: 'NewPass2026!',
        }),
      ).rejects.toThrow('كلمة المرور الحالية غير صحيحة');
    }
    await expect(
      auth.changePassword('u-admin', {
        currentPassword: 'OwnerPass2026!',
        newPassword: 'NewPass2026!',
      }),
    ).rejects.toThrow('محاولات دخول كثيرة جدًا');

    const fresh = makeFullAuth();
    await expect(
      fresh.changePassword('u-admin', {
        currentPassword: 'wrong-1',
        newPassword: 'NewPass2026!',
      }),
    ).rejects.toThrow('كلمة المرور الحالية غير صحيحة');
    const ok = await fresh.changePassword('u-admin', {
      currentPassword: 'OwnerPass2026!',
      newPassword: 'NewPass2026!',
    });
    expect(ok.changed).toBe(true);
    // After the success the counter is cleared: a new wrong guess is a
    // plain 401, not a lockout.
    await expect(
      fresh.changePassword('u-admin', {
        currentPassword: 'wrong-2',
        newPassword: 'NewPass2026!',
      }),
    ).rejects.toThrow('كلمة المرور الحالية غير صحيحة');
  }, 30000);

  it('R3-D123: 10 concurrent wrong passwords — 5 get 401, the rest 429 in-flight', async () => {
    const auth = makeFullAuth();
    const settled = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        auth.loginEmail({
          email: 'ahmed99220022@gmail.com',
          password: `wrong-${i}`,
        }),
      ),
    );
    const statuses = settled
      .map((s) => {
        expect(s.status).toBe('rejected');
        const e = (s as PromiseRejectedResult).reason as {
          getStatus?: () => number;
        };
        return e.getStatus?.();
      })
      .sort();
    expect(statuses).toEqual([
      401, 401, 401, 401, 401, 429, 429, 429, 429, 429,
    ]);
    // Correct password afterwards is still locked out.
    await expect(
      auth.loginEmail({ email: 'admin', password: 'OwnerPass2026!' }),
    ).rejects.toThrow('محاولات دخول كثيرة جدًا');
  }, 30000);

  it('phone activation issue: a code issued within the last 60 s blocks a second request (429)', async () => {
    // Team L: dead login-OTP endpoint removed; the activation issue
    // path carries the same cooldown/budget.
    const recent = { createdAt: new Date() };
    const auth = makeFullAuth(recent);
    await expect(
      (
        auth as never as { issuePhoneCode: (p: string) => Promise<unknown> }
      ).issuePhoneCode('01000000001'),
    ).rejects.toThrow('انتظر دقيقة');
    const free = makeFullAuth(null);
    const r = await (
      free as never as {
        issuePhoneCode: (p: string) => Promise<{ phone: string; code: string }>;
      }
    ).issuePhoneCode('01000000001');
    expect(r.phone).toBe('01000000001');
    expect(r.code).toMatch(/^\d{6}$/);
  });
});

describe('R64 reset password gate (D27) — login lockout rule', () => {
  it('correct password verifies and clears the failure count', async () => {
    const auth = makeAuth();
    await expect(
      auth.verifyPasswordForReset('u-admin', 'wrong-1'),
    ).rejects.toThrow('كلمة المرور غير صحيحة');
    const u = await auth.verifyPasswordForReset('u-admin', 'OwnerPass2026!');
    expect(u.id).toBe('u-admin');
    // بعد النجاح صُفّر العداد: إخفاق واحد جديد لا يقفل.
    await expect(
      auth.verifyPasswordForReset('u-admin', 'wrong-2'),
    ).rejects.toThrow('كلمة المرور غير صحيحة');
  });

  it('5 failures lock the identifier out — the 6th attempt is 429', async () => {
    const auth = makeAuth();
    for (let i = 1; i <= 5; i++) {
      await expect(
        auth.verifyPasswordForReset('u-admin', `wrong-${i}`),
      ).rejects.toThrow('كلمة المرور غير صحيحة');
    }
    await expect(
      auth.verifyPasswordForReset('u-admin', 'OwnerPass2026!'),
    ).rejects.toThrow('محاولات دخول كثيرة جدًا');
    await expect(
      auth.verifyPasswordForReset('u-admin', 'wrong-6'),
    ).rejects.toThrow('محاولات دخول كثيرة جدًا');
  });

  it('non-admin cannot use the gate', async () => {
    const users = {
      findOne: (): Promise<typeof ADMIN_ROW> =>
        Promise.resolve({ ...ADMIN_ROW, role: 'vendor' }),
    };
    const auth = new AuthService(
      users as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      auth.verifyPasswordForReset('u-admin', 'OwnerPass2026!'),
    ).rejects.toThrow('لمالك المنصة بس');
  });
});
