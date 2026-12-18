// فريق 12 (فلوس وتقارير) جولة 1/3 على main 03a8caa — عيب مؤكد:
// تقرير المالك بفلتر تاجر واحد (personType=vendor&personId=) كان
// يسرّب سطور استرداد «عبر الفترات» الخاصة بتجار آخرين إلى سطور
// التاجر المختار وإجمالياته (refunded/netSales/count)، لأن
// approvedRefundMap كان يصفّي بقائمة الأنشطة فقط عندما
// scope.kind='vendor' بينما فلتر المالك يبقي kind='all' ويضبط
// scope.vendorIds=[التاجر]. مثال محسوب: تاجر أ استرد 80 وتاجر ب
// استرد 50 — تقرير أ لازم refunded=80 لا 130، وكل سطوره vendorId=أ.
//
// Real HTTP against $API_BASE; seeded DB (SEED=true) like the other
// finance e2e specs. Fresh vendors/orders per run.
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiNested {
  [key: string]: unknown;
  amount?: number | string;
  netSales?: number | string;
  paid?: number | string;
  refundRequestId?: string;
  refunded?: number | string;
}
interface ApiRow {
  [key: string]: unknown;
  id?: string;
  lines?: ApiRow[];
  refund?: ApiNested | null;
  slug?: string;
  status?: string;
  total?: number | string;
  totals?: ApiNested | null;
  vendorId?: string | null;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  numeric: ['amount', 'netSales', 'paid', 'refunded', 'total'],
  record: ['refund', 'totals'],
  rows: ['lines'],
  string: [
    'code',
    'id',
    'refundRequestId',
    'slug',
    'status',
    'token',
    'vendorId',
  ],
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
          // vendorId is nullable only on the top-level auth user shape
          // (login/register: no vendor yet); nested rows must carry it.
          if (
            typeof value !== 'string' &&
            !(value === null && top && name === 'vendorId')
          )
            throw bad('string');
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
const get = (path: string, token?: string) => req('GET', path, token);

async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}

let seq = Math.floor(Date.now() / 1000) % 90000;
const freshPhone = () => `012${String(10000000 + seq++)}`;

async function freshCustomer(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id as string, token: v.body.token as string };
}

/** تاجر عمولة فقط 25% + منتج بسعر معلوم + طلب مدفوع ملغي باسترداد معتمد كامل. */
async function vendorWithRefund(owner: string, tag: string, price: number) {
  const vu = await freshCustomer(`تاجر فلوس ${tag} عام`);
  const buyer = await freshCustomer(`مشتري فلوس ${tag} عام`);
  const cats = await get('/categories');
  const rest = rowsOf(cats.body).find((c) => c.slug === 'restaurants');
  const v = await req('POST', '/vendors', vu.token, {
    nameAr: `نشاط فلوس ${tag} ${Date.now()}`,
    categoryId: rest?.id,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(v.status);
  const vendorId = v.body.id as string;
  const ap = await req('POST', `/vendors/${vendorId}/approve`, owner, {
    revenueModel: 'commission',
    commissionPercent: 25,
  });
  expect([200, 201]).toContain(ap.status);
  await req('PATCH', `/vendors/${vendorId}/payment-details`, vu.token, {
    paymentDetails: {
      wallets: { vodafone: '01001234567' },
      walletNames: { vodafone: 'محمد أحمد علي حسن' },
    },
  });
  await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/agree-terms`,
    vu.token,
    {},
  );
  const p = await req('POST', `/vendors/${vendorId}/products`, vu.token, {
    description: 'وصف منتج فلوس',
    nameAr: `منتج فلوس ${tag}`,
    categoryId: rest?.id,
    price,
    stock: 10,
  });
  expect([200, 201]).toContain(p.status);
  const o = await req('POST', '/orders', buyer.token, {
    vendorId,
    items: [{ productId: p.body.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'vodafone_cash',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(o.status);
  expect(Number(o.body.total)).toBe(price);
  const rc = await req('POST', `/orders/${o.body.id}/receipt`, buyer.token, {
    method: 'vodafone_cash',
    receiptNumber: `T12R1${String(tag).replace(/[^A-Za-z0-9]/g, '')}${Date.now()}`,
    amount: price,
  });
  expect([200, 201]).toContain(rc.status);
  const conf = await req(
    'POST',
    `/orders/${o.body.id}/confirm-payment`,
    vu.token,
  );
  expect([200, 201]).toContain(conf.status);
  const cx = await req('POST', `/orders/${o.body.id}/cancel`, buyer.token, {
    reason: 'اختبار فلوس',
  });
  expect(cx.body.status).toBe('cancelled');
  const refundId = cx.body.refund?.refundRequestId as string;
  expect(Number(cx.body.refund?.amount)).toBe(price);
  const ra = await req('POST', `/refunds/${refundId}/approve`, owner);
  expect(ra.status).toBe(201);
  return { vendorId };
}

describe('team12-r1 money reports — person-filter refund isolation', () => {
  let owner = '';
  let a: { vendorId: string };
  let b: { vendorId: string };

  beforeAll(async () => {
    owner = await ownerToken();
    a = await vendorWithRefund(owner, 'أول', 80);
    b = await vendorWithRefund(owner, 'ثان', 50);
  }, 180000);

  it('تقرير تاجر أ: refunded=80 فقط ولا سطر لتاجر آخر', async () => {
    const { status, body } = await get(
      `/finance/report?personType=vendor&personId=${a.vendorId}`,
      owner,
    );
    expect(status).toBe(200);
    expect(Number(body.totals?.paid)).toBe(80);
    expect(Number(body.totals?.refunded)).toBe(80);
    expect(Number(body.totals?.netSales)).toBe(0);
    for (const line of body.lines ?? []) {
      expect(line.vendorId).toBe(a.vendorId);
    }
  });

  it('تقرير تاجر ب: refunded=50 فقط ولا سطر لتاجر آخر', async () => {
    const { status, body } = await get(
      `/finance/report?personType=vendor&personId=${b.vendorId}`,
      owner,
    );
    expect(status).toBe(200);
    expect(Number(body.totals?.paid)).toBe(50);
    expect(Number(body.totals?.refunded)).toBe(50);
    expect(Number(body.totals?.netSales)).toBe(0);
    for (const line of body.lines ?? []) {
      expect(line.vendorId).toBe(b.vendorId);
    }
  });
});
