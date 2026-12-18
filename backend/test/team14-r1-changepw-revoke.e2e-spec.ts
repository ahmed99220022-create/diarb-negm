// فريق 14 (أمان) جولة 1/3 — عيب مؤكد: تغيير كلمة السر لم يكن يُبطل
// الجلسات الأخرى، فتوكن مسروق يفضل شغال بعد ما صاحب الحساب يغيّر
// كلمته. الإصلاح: رفع tokenVersion (زي logout وإعادة تعيين المالك)
// وإرجاع توكن جديد للجلسة الحالية عشان الواجهة تكمل بلا خروج قسري.
// Real HTTP against $API_BASE; seeded DB like the other e2e specs.
const BASE = process.env.API_BASE || 'http://localhost:3000';
async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
describe('team14 r1: change-password revokes other sessions', () => {
  it('old token dies, fresh token in response works, new password logs in', async () => {
    const phone = `012${20000000 + Math.floor(Math.random() * 7000000)}`;
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: 'عميل أمان عام ابن البلد',
    });
    expect(reg.status).toBe(201);
    const ver = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: reg.body.code,
    });
    expect([200, 201]).toContain(ver.status);
    const oldToken = ver.body.token as string;
    expect((await req('GET', '/auth/me', oldToken)).status).toBe(200);
    const ch = await req('POST', '/auth/change-password', oldToken, {
      currentPassword: 'TestPass2026!',
      newPassword: 'NewPass2026!x',
    });
    expect([200, 201]).toContain(ch.status);
    expect(typeof ch.body.token).toBe('string');
    expect(ch.body.token).not.toBe(oldToken);
    // stolen/old session revoked
    expect((await req('GET', '/auth/me', oldToken)).status).toBe(401);
    // current session continues with the fresh token
    expect((await req('GET', '/auth/me', ch.body.token)).status).toBe(200);
    // old password dead, new password works
    expect(
      (
        await req('POST', '/auth/login', undefined, {
          phone,
          password: 'TestPass2026!',
        })
      ).status,
    ).toBe(401);
    expect([200, 201]).toContain(
      (
        await req('POST', '/auth/login', undefined, {
          phone,
          password: 'NewPass2026!x',
        })
      ).status,
    );
  });
});
