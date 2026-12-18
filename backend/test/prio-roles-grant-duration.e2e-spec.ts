// مدة منح الصلاحيات (أولوية أحمد 2026-12-15): تفعيل/إيقاف أو
// تفعيل/إيقاف لمدة — e2e HTTP على $API_BASE بقاعدة مزروعة طازجة:
//  1. إسناد دور مخصص لمدة قصيرة: الصلاحية شغالة، وبعد المدة تقف
//     لوحدها ويرجع الموظف عميلًا عاديًا (من غير سحب يدوي).
//  2. تاريخ ماضي/غلط = 400 عربي، وتاريخ مع سحب الدور = 400.
//  3. إيقاف حساب لمدة: الدخول مرفوض عربي، وبعد المدة يرجع يدخل.
//     الحظر بتاريخ = 400 (الحظر ما بينتهيش من نفسه).
//  4. إيقاف التقييم لمدة: /auth/me يعرض القيمة الفعّالة قبل/بعد.
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(120000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body: body as any };
}
const freshPhone = () =>
  `015${String(Math.floor(10000000 + Math.random() * 89999999))}`;
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token as string;
}
async function freshCustomer(name: string) {
  name = lettersOnlyName(name);
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return {
    id: r.body.id as string,
    phone,
    token: v.body.token as string,
    name,
  };
}
const inSeconds = (s: number) => new Date(Date.now() + s * 1000).toISOString();

describe('مدة منح الصلاحيات — دور/إيقاف/خيارات لمدة', () => {
  it('دور مخصص لمدة: شغال ثم يقف لوحده ويرجع عميلًا', async () => {
    const owner = await ownerToken();
    const emp = await freshCustomer('موظف مدة الدور');
    const role = await req('POST', '/admin/roles', owner, {
      name: `دور مدة ${Date.now()}`,
      permissions: ['admin.reports'],
    });
    expect([200, 201]).toContain(role.status);
    // تاريخ ماضي = 400 عربي
    const past = await req(
      'POST',
      `/admin/users/${emp.id}/assign-role`,
      owner,
      {
        customRoleId: role.body.id,
        expiresAt: inSeconds(-60),
      },
    );
    expect(past.status).toBe(400);
    expect(JSON.stringify(past.body)).toContain('المستقبل');
    // تاريخ مع سحب = 400
    const revokeDated = await req(
      'POST',
      `/admin/users/${emp.id}/assign-role`,
      owner,
      {
        customRoleId: null,
        expiresAt: inSeconds(3600),
      },
    );
    expect(revokeDated.status).toBe(400);
    // منح لمدة 3 ثوانٍ
    const grant = await req(
      'POST',
      `/admin/users/${emp.id}/assign-role`,
      owner,
      {
        customRoleId: role.body.id,
        expiresAt: inSeconds(3),
      },
    );
    expect([200, 201]).toContain(grant.status);
    expect(grant.body.customRoleExpiresAt).toBeTruthy();
    const during = await req('GET', '/auth/permissions', emp.token);
    expect(JSON.stringify(during.body)).toContain('admin.reports');
    await sleep(3600);
    const after = await req('GET', '/auth/permissions', emp.token);
    expect(JSON.stringify(after.body)).not.toContain('admin.reports');
    expect(JSON.stringify(after.body)).toContain('orders.create'); // عميل عادي
  });

  it('إيقاف حساب لمدة يفك نفسه، والحظر بتاريخ مرفوض', async () => {
    const owner = await ownerToken();
    const cust = await freshCustomer('عميل إيقاف مؤقت');
    const banDated = await req(
      'PATCH',
      `/admin/users/${cust.id}/status`,
      owner,
      {
        status: 'banned',
        expiresAt: inSeconds(3600),
      },
    );
    expect(banDated.status).toBe(400);
    const suspend = await req(
      'PATCH',
      `/admin/users/${cust.id}/status`,
      owner,
      {
        status: 'suspended',
        expiresAt: inSeconds(3),
      },
    );
    expect([200, 201]).toContain(suspend.status);
    expect(suspend.body.statusExpiresAt).toBeTruthy();
    const blocked = await req('POST', '/auth/login', undefined, {
      phone: cust.phone,
      password: 'TestPass2026!',
    });
    expect(blocked.status).toBe(401);
    expect(JSON.stringify(blocked.body)).toContain('موقوف');
    expect(JSON.stringify(blocked.body)).not.toContain('suspended');
    await sleep(3600);
    const back = await req('POST', '/auth/login', undefined, {
      phone: cust.phone,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(back.status);
  });

  it('إيقاف التقييم لمدة: القيمة الفعّالة في /auth/me قبل وبعد', async () => {
    const owner = await ownerToken();
    const cust = await freshCustomer('عميل تقييم مؤقت');
    const off = await req(
      'PATCH',
      `/admin/users/${cust.id}/can-review`,
      owner,
      {
        canReview: false,
        expiresAt: inSeconds(3),
      },
    );
    expect([200, 201]).toContain(off.status);
    const meDuring = await req('GET', '/auth/me', cust.token);
    expect(meDuring.body.canReview).toBe(false);
    await sleep(3600);
    const meAfter = await req('GET', '/auth/me', cust.token);
    expect(meAfter.body.canReview).toBe(true);
    // تاريخ مع التفعيل = 400
    const bad = await req(
      'PATCH',
      `/admin/users/${cust.id}/can-review`,
      owner,
      {
        canReview: true,
        expiresAt: inSeconds(3600),
      },
    );
    expect(bad.status).toBe(400);
  });
});
