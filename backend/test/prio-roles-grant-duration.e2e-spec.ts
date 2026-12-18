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

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  canReview?: boolean;
  customRoleExpiresAt?: string | null;
  id?: string;
  phone?: string | null;
  status?: string;
  statusExpiresAt?: string | null;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['canReview'],
  nullableString: ['customRoleExpiresAt', 'phone', 'statusExpiresAt'],
  string: ['code', 'id', 'status', 'token'],
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function checkApiRecord(record: Record<string, unknown>, top: boolean): void {
  for (const [kind, names] of Object.entries(API_FIELD_KINDS)) {
    for (const name of names) {
      if (!top && (name === 'token' || name === 'code')) continue;
      const value = record[name];
      if (value === undefined || kind === 'unknown') continue;
      const bad = (want: string): TypeError =>
        new TypeError(`API field ${name}: expected ${want}`);
      switch (kind) {
        case 'string':
          if (typeof value !== 'string') throw bad('string');
          break;
        case 'nullableString':
          if (value !== null && typeof value !== 'string')
            throw bad('string | null');
          break;
        case 'number':
          if (typeof value !== 'number') throw bad('number');
          break;
        case 'numeric':
          if (typeof value !== 'number' && typeof value !== 'string')
            throw bad('number | string');
          break;
        case 'nullableNumeric':
          if (
            value !== null &&
            typeof value !== 'number' &&
            typeof value !== 'string'
          )
            throw bad('number | string | null');
          break;
        case 'nullableNumber':
          if (value !== null && typeof value !== 'number')
            throw bad('number | null');
          break;
        case 'boolean':
          if (typeof value !== 'boolean') throw bad('boolean');
          break;
        case 'message':
          if (
            typeof value !== 'string' &&
            !(Array.isArray(value) && value.every((v) => typeof v === 'string'))
          )
            throw bad('string | string[]');
          break;
        case 'strings':
          if (
            !Array.isArray(value) ||
            !value.every((v) => typeof v === 'string')
          )
            throw bad('string[]');
          break;
        case 'rows':
          if (!Array.isArray(value)) throw bad('array');
          for (const row of value) {
            if (!isRecord(row)) throw bad('array of objects');
            checkApiRecord(row, false);
          }
          break;
        case 'record':
          if (value !== null) {
            if (!isRecord(value)) throw bad('object | null');
            checkApiRecord(value, false);
          }
          break;
        case 'sections':
          if (!isRecord(value)) throw bad('object');
          for (const v of Object.values(value))
            if (typeof v !== 'number') throw bad('Record<string, number>');
          break;
      }
    }
  }
}
function parseApiBody(value: unknown): ApiBody {
  if (Array.isArray(value)) {
    for (const row of value) {
      if (!isRecord(row)) throw new TypeError('API list row: expected object');
      checkApiRecord(row, false);
    }
    return value as ApiBody;
  }
  if (isRecord(value)) {
    checkApiRecord(value, true);
    return value as ApiBody;
  }
  return parseApiBody({});
}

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
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body: parseApiBody(body) };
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
