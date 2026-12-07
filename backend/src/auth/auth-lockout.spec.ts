// R64 (D27) — بوابة كلمة المرور لإعادة التعيين: نفس مسار
// الدخول — مقارنة bcrypt + عداد القفل المشترك (5 إخفاقات في
// 15 دقيقة لنفس المعرّف ثم 429؛ نجاح واحد يصفّر العداد).
// يبني AuthService بمستودع مستخدمين وهمي (لا قاعدة بيانات).
import * as bcrypt from 'bcrypt';
import { AuthService } from '../auth/auth.module';

const HASH = bcrypt.hashSync('OwnerPass2026!', 10);
const ADMIN_ROW = { id: 'u-admin', role: 'admin', phone: '01000000000', passwordHash: HASH, fullName: 'المالك' };

function makeAuth() {
  const users = { findOne: async () => ADMIN_ROW };
  return new AuthService(users as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
}

describe('R64 reset password gate (D27) — login lockout rule', () => {
  it('correct password verifies and clears the failure count', async () => {
    const auth = makeAuth();
    await expect(auth.verifyPasswordForReset('u-admin', 'wrong-1')).rejects.toThrow('Invalid password');
    const u = await auth.verifyPasswordForReset('u-admin', 'OwnerPass2026!');
    expect(u.id).toBe('u-admin');
    // بعد النجاح صُفّر العداد: إخفاق واحد جديد لا يقفل.
    await expect(auth.verifyPasswordForReset('u-admin', 'wrong-2')).rejects.toThrow('Invalid password');
  });

  it('5 failures lock the identifier out — the 6th attempt is 429', async () => {
    const auth = makeAuth();
    for (let i = 1; i <= 5; i++) {
      await expect(auth.verifyPasswordForReset('u-admin', `wrong-${i}`)).rejects.toThrow('Invalid password');
    }
    await expect(auth.verifyPasswordForReset('u-admin', 'OwnerPass2026!')).rejects.toThrow('Too many login attempts');
    await expect(auth.verifyPasswordForReset('u-admin', 'wrong-6')).rejects.toThrow('Too many login attempts');
  });

  it('non-admin cannot use the gate', async () => {
    const users = { findOne: async () => ({ ...ADMIN_ROW, role: 'vendor' }) };
    const auth = new AuthService(users as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await expect(auth.verifyPasswordForReset('u-admin', 'OwnerPass2026!')).rejects.toThrow('Only the owner');
  });
});
