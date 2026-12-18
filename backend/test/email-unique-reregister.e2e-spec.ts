// Ahmed 2026-12-12: one email = one customer; NO self-delete button —
// a returning customer logs in with the same email and finds his data
// and activity records intact. Only owner permanent deletion frees the
// email (and phone) to register again as a brand-new account.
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
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as any,
  };
}
describe('email uniqueness + return restores data + owner delete frees email', () => {
  const stamp = Date.now();
  const email = `rereg-${stamp}@example.test`;
  const phone = `010${String(stamp).slice(-8)}`;
  const name = 'اختبار إعادة تسجيل عميل';
  const pw = 'TestPass2026!';
  let firstId = '';
  let token = '';

  it('registers and activates', async () => {
    const r = await req('POST', '/auth/register-email', undefined, {
      fullName: name,
      email,
      password: pw,
      phone,
    });
    expect([200, 201]).toContain(r.status);
    firstId = r.body.id;
    expect(firstId).toBeTruthy();
    const c = await req(
      'GET',
      `/_test/last-code?email=${encodeURIComponent(email)}`.replace(
        '/_test',
        '/auth/_test',
      ),
    );
    expect(c.body.code).toBeTruthy();
    const v = await req('POST', '/auth/verify-email', undefined, {
      email,
      code: c.body.code,
    });
    expect([200, 201]).toContain(v.status);
    token = v.body.token;
    expect(token).toBeTruthy();
  });
  it('duplicate same email (any case) rejected; same phone rejected', async () => {
    const dup = await req('POST', '/auth/register-email', undefined, {
      fullName: name,
      email: email.toUpperCase(),
      password: pw,
      phone: `011${String(stamp).slice(-8)}`,
    });
    expect(dup.status).toBe(400);
    const dupPhone = await req('POST', '/auth/register-email', undefined, {
      fullName: name,
      email: `other-${stamp}@example.test`,
      password: pw,
      phone,
    });
    expect(dupPhone.status).toBe(400);
  });
  it('no self-delete endpoint; returning login restores same account/data', async () => {
    expect(
      (
        await req('POST', '/admin/delete-me', token, {
          password: pw,
          confirm: 'احذف',
        })
      ).status,
    ).toBe(404);
    const back = await req('POST', '/auth/login-email', undefined, {
      email,
      password: pw,
    });
    expect([200, 201]).toContain(back.status);
    expect(back.body.token).toBeTruthy();
    const me = await req('GET', '/auth/me', back.body.token);
    expect(me.body.id).toBe(firstId);
    expect(me.body.email).toBe(email);
    expect(me.body.phone).toBe(phone);
  });
  it('owner permanent deletion frees email + phone', async () => {
    const ownerPw = process.env.OWNER_PASSWORD;
    if (!ownerPw) throw new Error('OWNER_PASSWORD env var is required');
    const owner = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: ownerPw,
    });
    expect(owner.body.token).toBeTruthy();
    const del = await req(
      'DELETE',
      `/admin/users/${firstId}`,
      owner.body.token,
    );
    expect([200, 201]).toContain(del.status);
    expect(
      (
        await req('POST', '/auth/login-email', undefined, {
          email,
          password: pw,
        })
      ).status,
    ).toBe(401);
  });
  it('same email + phone register again as a NEW account and activate', async () => {
    const r = await req('POST', '/auth/register-email', undefined, {
      fullName: name,
      email,
      password: pw,
      phone,
    });
    expect([200, 201]).toContain(r.status);
    expect(r.body.id).toBeTruthy();
    expect(r.body.id).not.toBe(firstId);
    const c = await req(
      'GET',
      `/auth/_test/last-code?email=${encodeURIComponent(email)}`,
    );
    const v = await req('POST', '/auth/verify-email', undefined, {
      email,
      code: c.body.code,
    });
    expect([200, 201]).toContain(v.status);
    expect(v.body.token).toBeTruthy();
    const me = await req('GET', '/auth/me', v.body.token);
    expect(me.body.id).toBe(r.body.id);
  });
});
