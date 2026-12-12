// Ahmed 2026-12-12: one email = one customer; permanent self-delete
// frees the email (and phone) to register again as a brand-new account.
const BASE = process.env.API_BASE || 'http://localhost:3000';
async function req(method: string, path: string, token?: string, payload?: unknown) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}
describe('email uniqueness + delete + re-register', () => {
  const stamp = Date.now();
  const email = `rereg-${stamp}@example.test`;
  const phone = `010${String(stamp).slice(-8)}`;
  const name = 'اختبار إعادة تسجيل عميل';
  const pw = 'TestPass2026!';
  let firstId = ''; let token = '';

  it('registers and activates', async () => {
    const r = await req('POST', '/auth/register-email', undefined, { fullName: name, email, password: pw, phone });
    expect([200, 201]).toContain(r.status); firstId = r.body.id; expect(firstId).toBeTruthy();
    const c = await req('GET', `/_test/last-code?email=${encodeURIComponent(email)}`.replace('/_test', '/auth/_test'));
    expect(c.body.code).toBeTruthy();
    const v = await req('POST', '/auth/verify-email', undefined, { email, code: c.body.code });
    expect([200, 201]).toContain(v.status); token = v.body.token; expect(token).toBeTruthy();
  });
  it('duplicate same email (any case) rejected; same phone rejected', async () => {
    const dup = await req('POST', '/auth/register-email', undefined,
      { fullName: name, email: email.toUpperCase(), password: pw, phone: `011${String(stamp).slice(-8)}` });
    expect(dup.status).toBe(400);
    const dupPhone = await req('POST', '/auth/register-email', undefined,
      { fullName: name, email: `other-${stamp}@example.test`, password: pw, phone });
    expect(dupPhone.status).toBe(400);
  });
  it('self-delete needs password + confirm word, then succeeds', async () => {
    expect((await req('POST', '/admin/delete-me', token, { password: 'wrong-pass', confirm: 'احذف' })).status).toBe(401);
    expect((await req('POST', '/admin/delete-me', token, { password: pw, confirm: 'تمام' })).status).toBe(400);
    const del = await req('POST', '/admin/delete-me', token, { password: pw, confirm: 'احذف' });
    expect([200, 201]).toContain(del.status); expect(del.body.deleted).toBe(true);
    expect((await req('GET', '/auth/me', token)).status).toBe(401);
    expect((await req('POST', '/auth/login-email', undefined, { email, password: pw })).status).toBe(401);
  });
  it('same email + phone register again as a NEW account and activate', async () => {
    const r = await req('POST', '/auth/register-email', undefined, { fullName: name, email, password: pw, phone });
    expect([200, 201]).toContain(r.status);
    expect(r.body.id).toBeTruthy(); expect(r.body.id).not.toBe(firstId);
    const c = await req('GET', `/auth/_test/last-code?email=${encodeURIComponent(email)}`);
    const v = await req('POST', '/auth/verify-email', undefined, { email, code: c.body.code });
    expect([200, 201]).toContain(v.status); expect(v.body.token).toBeTruthy();
    const me = await req('GET', '/auth/me', v.body.token);
    expect(me.body.id).toBe(r.body.id);
  });
});
