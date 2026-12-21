// F32 email-flows — parallel-resend double-send race (audit finding A7).
//
// Two concurrent POST /auth/resend-code for the same email both passed
// the 60 s cooldown check (read-then-write: both read "last code is old"
// before either wrote the new row) and both sent a mail — the user got
// two different codes and only the newest verified (live audit:
// statuses [201, 201], 3 outbox mails for one register + one resend
// round). The fix serializes code issues per email+purpose in
// AuthService.issueEmailCode, so the second caller re-reads the
// cooldown AFTER the first send committed and gets 429 instead.
//
// Builds AuthService with mock repos (same pattern as
// auth-lockout.spec.ts) — no database. The mock OTP store is a mutable
// `latest` row, so a second cooldown check after a successful issue
// sees the just-created row, exactly like the real table.
import { AuthService } from '../auth/auth.module';

const EMAIL = 'race@example.test';

function makeAuth(mailer: { sendActivationCode: jest.Mock }) {
  const user = {
    email: EMAIL,
    emailVerified: false,
    fullName: 'اختبار اختبار اختبار اختبار',
  };
  const users = { findOne: () => Promise.resolve({ ...user }) };
  // Mutable "latest OTP row", shared across calls like the real table.
  interface OtpRow {
    createdAt: Date;
    [key: string]: unknown;
  }
  let latest: OtpRow | null = {
    createdAt: new Date(Date.now() - 120 * 1000),
  }; // old code, cooldown expired
  const otps = {
    findOne: () => Promise.resolve(latest),
    create: (x: Record<string, unknown>): OtpRow => ({
      ...x,
      id: 'otp-' + Math.random(),
      createdAt: new Date(),
    }),
    save: (x: OtpRow) => {
      latest = { ...x, createdAt: new Date() };
      return Promise.resolve(latest);
    },
    update: () => Promise.resolve({}),
    delete: () => {
      latest = null;
      return Promise.resolve();
    },
  };
  const employees = { findOne: () => Promise.resolve(null) };
  const vendors = { find: () => Promise.resolve([]) };
  const couriers = { findOne: () => Promise.resolve(null) };
  const audit = {
    save: <T>(x: T) => Promise.resolve(x),
    create: <T>(x: T) => x,
  };
  const roles = { findOne: () => Promise.resolve(null) };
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
    mailer as never,
  );
}

describe('F32 email-flows — parallel resend-code must not double-send', () => {
  it('two concurrent resends: exactly one mail, the other gets 429', async () => {
    const sendActivationCode = jest.fn(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ sent: true, transport: 'file' as const }),
            30,
          ),
        ),
    );
    const auth = makeAuth({ sendActivationCode });
    const results = await Promise.allSettled([
      auth.resendEmailCode(EMAIL),
      auth.resendEmailCode(EMAIL),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(sendActivationCode).toHaveBeenCalledTimes(1);
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as Error).message).toMatch(
      /انتظر (دقيقة|شوية) قبل طلب كود جديد/,
    );
  });

  it('sequential resends after the cooldown still work (no deadlock)', async () => {
    const sendActivationCode = jest.fn(() =>
      Promise.resolve({
        sent: true,
        transport: 'file' as const,
      }),
    );
    const auth = makeAuth({ sendActivationCode });
    const first = await auth.resendEmailCode(EMAIL);
    expect(first.sent).toBe(true);
    // Second resend immediately after: 429 (cooldown), not a hang.
    await expect(auth.resendEmailCode(EMAIL)).rejects.toThrow(
      /انتظر (دقيقة|شوية) قبل طلب كود جديد/,
    );
    expect(sendActivationCode).toHaveBeenCalledTimes(1);
  });
});
