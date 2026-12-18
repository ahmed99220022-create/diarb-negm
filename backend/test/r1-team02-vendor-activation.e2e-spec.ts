// R1-T02 (2026-12-11) — اعتماد مرفوض الشروط لازم يسيب الطلب pending:
// مبلغ/عمولة سالبة أو باقة غير موجودة كانت بتقلب النشاط approved
// ومفعّل بصلاحيات كاملة بلا شروط رغم رجوع خطأ للمالك (تجاوز كل
// نماذج الإيراد). وكمان التجربة/تغيير الرسوم لنشاط pending/مرفوض.
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  id?: string;
  items?: ApiRow[];
  nameAr?: string;
  slug?: string;
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  rows: ['items'],
  string: ['code', 'id', 'nameAr', 'slug', 'status', 'token'],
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
function rowsOf(value: unknown): ApiRow[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function mustRow(row: ApiRow | undefined, label: string): ApiRow {
  if (!row) throw new Error(`expected API row not found: ${label}`);
  return row;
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
  return {
    status: res.status,
    body: parseApiBody(await res.json().catch(() => ({}))),
  };
}
let seq = 0;
const uniq = (b: string) => `${b} R1T02 ${Date.now()}-${seq++}`;
async function freshUser() {
  const phone = `011${String(Date.now()).slice(-7)}${seq++ % 10}`;
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'PFIRST test user عام',
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  return { id: r.body.id as string, phone, token: v.body.token as string };
}
describe('R1-T02 vendor activation — rejected approve leaves request pending', () => {
  let admin: string;
  let restCat: ApiRow;
  beforeAll(async () => {
    const r = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(r.status);
    admin = r.body.token ?? '';
    const cats = await req('GET', '/categories');
    restCat = mustRow(
      rowsOf(cats.body).find((c) => c.slug === 'restaurants'),
      'restaurants category',
    );
    expect(restCat).toBeTruthy();
  });
  async function pendingVendor() {
    const owner = await freshUser();
    const r = await req('POST', '/vendors', owner.token, {
      nameAr: uniq('مطعم اعتماد'),
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(r.status);
    expect(r.body.status).toBe('pending');
    return { owner, vendor: r.body };
  }
  async function statusOf(id: string) {
    const r = await req('GET', `/vendors/${id}`, admin);
    expect(r.status).toBe(200);
    return r.body.status;
  }
  it.each([
    ['amountMonthly=-500', { amountMonthly: -500, commissionPercent: 0 }],
    ['commissionPercent=-5', { amountMonthly: 0, commissionPercent: -5 }],
    ['commissionPercent=101', { amountMonthly: 0, commissionPercent: 101 }],
    ['bogus planId', { planId: '00000000-0000-4000-8000-000000000099' }],
    ['non-uuid planId', { planId: 'not-a-plan' }],
    [
      'non-uuid categoryId',
      { amountMonthly: 0, commissionPercent: 0, categoryId: 'not-a-cat' },
    ],
    [
      'non-uuid ownerId',
      { amountMonthly: 0, commissionPercent: 0, ownerId: 'not-a-user' },
    ],
  ])(
    'approve with %s is rejected and vendor stays pending',
    async (_n, terms: Record<string, unknown>) => {
      const { owner, vendor } = await pendingVendor();
      const r = await req('POST', `/vendors/${vendor.id}/approve`, admin, {
        ownerId: owner.id,
        categoryId: restCat.id,
        ...terms,
      });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(await statusOf(vendor.id ?? '')).toBe('pending');
      // واعتماد صحيح بعدها يشتغل عادي (الطلب ما اتكسرش).
      const ok = await req('POST', `/vendors/${vendor.id}/approve`, admin, {
        ownerId: owner.id,
        categoryId: restCat.id,
        amountMonthly: 0,
        commissionPercent: 0,
      });
      expect([200, 201]).toContain(ok.status);
      expect(await statusOf(vendor.id ?? '')).toBe('approved');
    },
  );
  it('owner-create with negative amount creates nothing', async () => {
    const owner = await freshUser();
    const nameAr = uniq('مطعم إنشاء مالك');
    const r = await req('POST', '/vendors/owner', admin, {
      nameAr,
      ownerId: owner.id,
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      amountMonthly: -500,
      commissionPercent: 0,
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const list = await req('GET', `/vendors?ownerId=${owner.id}`, admin);
    const rows = rowsOf(list.body).length
      ? rowsOf(list.body)
      : (list.body.items ?? []);
    expect(rows.some((x) => x.nameAr === nameAr)).toBe(false);
  });
  it('grant-trial / change-fees on pending or rejected vendor are rejected', async () => {
    const { vendor } = await pendingVendor();
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Africa/Cairo',
    });
    const trial = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/grant-trial`,
      admin,
      { days: 7 },
    );
    expect(trial.status).toBeGreaterThanOrEqual(400);
    const fees = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/change-fees`,
      admin,
      { amountMonthly: 300, effectiveDate: today },
    );
    expect(fees.status).toBeGreaterThanOrEqual(400);
    const rej = await req('PATCH', `/vendors/${vendor.id}/status`, admin, {
      status: 'rejected',
    });
    expect(rej.status).toBe(200);
    const trial2 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/grant-trial`,
      admin,
      { days: 7 },
    );
    expect(trial2.status).toBeGreaterThanOrEqual(400);
    const fees2 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/change-fees`,
      admin,
      { amountMonthly: 300, effectiveDate: today },
    );
    expect(fees2.status).toBeGreaterThanOrEqual(400);
    expect(await statusOf(vendor.id ?? '')).toBe('rejected');
  });
});
