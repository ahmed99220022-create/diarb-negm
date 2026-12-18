// فريق ٤ جولة ١ (2026-12-12) — صلاحية deliveries.assign الممنوحة
// لموظف فريق التاجر كانت ميتة: قابلة للمنح في صف الفريق، لكن
// PermissionsGuard ما كانش بيحلّ نشاط مسارات التوصيل (لا معرّف في
// GET /deliveries/vendor، و?vendorId= في available-couriers، و:id
// مهمة توصيل في assign) فالموظف ياخد 403 قبل الخدمة، وخدمة
// الإسناد نفسها كانت صاحب-النشاط-بس. الإصلاح: الحارس يحلّ النشاط
// من الاستعلام/المهمة (ومسار القائمة بلا معرّف يكفيه صف فريق نشط
// بالصلاحية لأن الخدمة تنطّق الصفوف)، والإسناد يقبل موظف فريق أي
// تاجر في المهمة بصلاحية deliveries.assign الصريحة.
// HTTP على $API_BASE بقاعدة مزروعة (نفس نمط idea2) — بلا اعتماد
// على بذرة مطعم: النشاط والمنتج يُبنيان هنا.
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(90000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  courierId?: string | null;
  id?: string;
  name?: string;
  orderId?: string | null;
  phone?: string | null;
  slug?: string;
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  nullableString: ['courierId', 'orderId', 'phone'],
  string: ['code', 'id', 'name', 'slug', 'status', 'token'],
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
let seq = 0;
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
async function freshCustomer(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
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

describe('team4 delivery employee assign (deliveries.assign grant works)', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  const tag = `t4${Date.now()}`;
  let restOwner!: Awaited<ReturnType<typeof freshCustomer>>;
  let restVendor!: ApiBody;
  let product!: ApiBody;
  let staffAssign!: Awaited<ReturnType<typeof freshCustomer>>;
  let staffViewOnly!: Awaited<ReturnType<typeof freshCustomer>>;
  let courierId = '';

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token ?? '';
    for (const c of (await req('GET', '/categories', admin)).body)
      if (c.slug && c.id) cats[c.slug] = c.id;

    restOwner = await freshCustomer('صاحب مطعم إسناد موظف فريق اربعة');
    const join = await req('POST', '/vendors', restOwner.token, {
      nameAr: `مطعم إسناد موظف ${tag}`,
      categoryId: cats['restaurants'],
      phone: restOwner.phone,
      city: 'ديرب نجم',
      area: 'ديرب نجم',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: 'مطعم' },
        instapay: 'team4@instapay',
        instapayName: 'مطعم',
      },
    });
    expect([200, 201]).toContain(join.status);
    restVendor = join.body;
    const ap = await req('POST', `/vendors/${restVendor.id}/approve`, admin, {
      categoryId: cats['restaurants'],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const prod = await req(
      'POST',
      `/vendors/${restVendor.id}/products`,
      restOwner.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: 'منتج إسناد موظف',
        categoryId: cats['restaurants'],
        price: 50,
        stock: 100,
      },
    );
    expect([200, 201]).toContain(prod.status);
    product = prod.body;

    async function addStaff(name: string, permissions: string[]) {
      const u = await freshCustomer(name);
      const inv = await req(
        'POST',
        `/vendors/${restVendor.id}/team-invitations`,
        restOwner.token,
        {
          name: u.name,
          phone: u.phone,
          role: 'staff',
          permissions,
        },
      );
      expect([200, 201]).toContain(inv.status);
      const acc = await req(
        'POST',
        `/team-invitations/${inv.body.id}/accept`,
        u.token,
        {},
      );
      expect([200, 201]).toContain(acc.status);
      return u;
    }
    staffAssign = await addStaff('موظف إسناد توصيل فريق اربعة', [
      'deliveries.view',
      'deliveries.assign',
      'orders.view',
    ]);
    staffViewOnly = await addStaff('موظف عرض توصيل فريق اربعة', [
      'deliveries.view',
    ]);

    const courierU = await freshCustomer('مندوب إسناد موظف فريق اربعة');
    const cj = await req('POST', '/couriers/join-request', courierU.token, {
      detail: 'حر',
      gpsAcknowledged: true,
      companyId: null,
    });
    expect([200, 201]).toContain(cj.status);
    courierId = cj.body.id ?? '';
    await req('PATCH', `/couriers/${courierId}/approve`, admin, {});
    await req('PATCH', '/couriers/me', courierU.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
    });
    await req('PATCH', '/couriers/me/availability', courierU.token, {
      availability: 'available',
    });
  });

  it('موظف deliveries.assign يقرأ مهام نشاطه والمناديب المتاحين ويسند فعليًا', async () => {
    const list = await req('GET', '/deliveries/vendor', staffAssign.token);
    expect(list.status).toBe(200);
    const avail = await req(
      'GET',
      `/deliveries/available-couriers?vendorId=${restVendor.id}`,
      staffAssign.token,
    );
    expect(avail.status).toBe(200);
    expect(rowsOf(avail.body).some((c) => c.id === courierId)).toBe(true);

    const buyer = await freshCustomer('زبون إسناد موظف فريق اربعة');
    const order = await req('POST', '/orders', buyer.token, {
      vendorId: restVendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    await req('PATCH', `/orders/${order.body.id}/status`, restOwner.token, {
      status: 'confirmed',
      prepMinutes: 0,
    });
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = rowsOf(pool.body).find((d) => d.orderId === order.body.id);
    expect(task).toBeTruthy();

    // عرض-بس ما يسندش ولا يقرأ قائمة الإسناد.
    expect(
      (await req('GET', '/deliveries/vendor', staffViewOnly.token)).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/deliveries/${task?.id}/assign`,
          staffViewOnly.token,
          { courierId },
        )
      ).status,
    ).toBe(403);

    const asg = await req(
      'POST',
      `/deliveries/${task?.id}/assign`,
      staffAssign.token,
      { courierId },
    );
    expect([200, 201]).toContain(asg.status);
    expect(asg.body.courierId).toBe(courierId);
  });
});
