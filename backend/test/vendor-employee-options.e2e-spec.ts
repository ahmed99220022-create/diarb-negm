// خيارات التاجر على موظفيه (2026-12-15): مدد تفعيل/تعطيل مؤقتة
// لكل صلاحية/للمعضوية، لكل نشاط لوحده، والمنح لصاحب النشاط بس.
// Real HTTP against $API_BASE, seeded synthetic DB.
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(60000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  effectivePermissions?: string[];
  effectiveStatus?: string;
  id?: string;
  name?: string;
  permissionWindows?: ApiRow[];
  phone?: string | null;
  slug?: string;
  status?: string;
  teamMemberships?: ApiRow[];
  userId?: string;
  vendorId?: string | null;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  nullableString: ['phone'],
  rows: ['permissionWindows', 'teamMemberships'],
  string: [
    'code',
    'effectiveStatus',
    'id',
    'name',
    'slug',
    'status',
    'token',
    'userId',
    'vendorId',
  ],
  strings: ['effectivePermissions'],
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
let SEQ = 0;
async function freshUser() {
  SEQ += 1;
  const phone = `015${String(Date.now() % 1000).padStart(3, '0')}${String(SEQ).padStart(5, '0')}`;
  const name = lettersOnlyName(`موظف مدد ${SEQ} اختبار`);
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
    phone,
    id: r.body.id as string,
    token: v.body.token as string,
    name,
  };
}
async function ownerToken() {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token as string;
}
async function makeVendor(
  owner: { token: string },
  name: string,
  catId: string,
) {
  const v = await req('POST', '/vendors', owner.token, {
    nameAr: name,
    categoryId: catId,
    phone: '01000000003',
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
    paymentDetails: {
      wallets: { vodafone: '01044444444' },
      walletNames: { vodafone: name },
      instapay: 'emp-opt@instapay',
      instapayName: name,
    },
  });
  expect([200, 201]).toContain(v.status);
  const vid = v.body.id ?? '';
  const admin = await ownerToken();
  const ap = await req('POST', `/vendors/${vid}/approve`, admin, {
    categoryId: catId,
    revenueModel: 'subscription',
    amountMonthly: 300,
    commissionPercent: 0,
  });
  expect([200, 201]).toContain(ap.status);
  const sub = await req(
    'POST',
    `/subscriptions/vendor/${vid}/submit-receipt`,
    owner.token,
    {
      method: 'instapay',
      receiptNumber: `EMPOPT-${vid.slice(0, 8)}`,
      amount: 300,
    },
  );
  expect([200, 201]).toContain(sub.status);
  const cf = await req(
    'POST',
    `/subscriptions/receipts/${sub.body.id}/confirm`,
    admin,
    { reason: 'تحقق' },
  );
  expect([200, 201]).toContain(cf.status);
  return vid;
}
const inHour = () => new Date(Date.now() + 3600000).toISOString();

describe('vendor employee options — timed windows per activity', () => {
  let owner!: Awaited<ReturnType<typeof freshUser>>;
  let emp!: Awaited<ReturnType<typeof freshUser>>;
  let vendorA: string;
  let vendorB: string;
  let memberId: string;

  beforeAll(async () => {
    const admin = await ownerToken();
    const c = await req('GET', '/categories', admin);
    const cats = Object.fromEntries(
      rowsOf(c.body).map((x) => [x.slug ?? '', x.id ?? '']),
    );
    owner = await freshUser();
    emp = await freshUser();
    vendorA = await makeVendor(owner, 'نشاط مدد أ', cats.pharmacies);
    vendorB = await makeVendor(owner, 'نشاط مدد ب', cats.pharmacies);
    // Invite carries a temporary payments.view allow on top of permanent orders.view.
    const inv = await req(
      'POST',
      `/vendors/${vendorA}/team-invitations`,
      owner.token,
      {
        name: emp.name,
        phone: emp.phone,
        role: 'cashier',
        permissions: ['orders.view'],
        permissionWindows: [
          { code: 'payments.view', effect: 'allow', endsAt: inHour() },
        ],
      },
    );
    expect([200, 201]).toContain(inv.status);
    expect(inv.body.permissionWindows).toHaveLength(1);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const team = await req('GET', `/vendors/${vendorA}/team`, owner.token);
    const row = (rowsOf(team.body) ?? []).find((m) => m.userId === emp.id);
    expect(row).toBeTruthy();
    memberId = row?.id ?? '';
    expect(row?.effectivePermissions).toEqual(
      expect.arrayContaining(['orders.view', 'payments.view']),
    );
    expect(row?.effectiveStatus).toBe('active');
  });

  it('employee /auth/me shows effective (window) permissions for activity A only', async () => {
    const me = await req('GET', '/auth/me', emp.token);
    expect(me.status).toBe(200);
    const ms = me.body.teamMemberships ?? [];
    expect(ms).toHaveLength(1);
    expect(ms[0].vendorId).toBe(vendorA);
    expect(ms[0].effectivePermissions).toEqual(
      expect.arrayContaining(['orders.view', 'payments.view']),
    );
    // Cross-activity: same owner, second activity — no membership, no team list.
    const teamB = await req('GET', `/vendors/${vendorB}/team`, emp.token);
    expect(teamB.status).toBe(403);
  });

  it('owner temporary deny removes a permanent permission; clearing restores it', async () => {
    const patch = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      owner.token,
      {
        permissionWindows: [
          { code: 'orders.view', effect: 'deny', endsAt: inHour() },
        ],
      },
    );
    expect([200, 201]).toContain(patch.status);
    expect(patch.body.effectivePermissions).not.toContain('orders.view');
    const me = await req('GET', '/auth/me', emp.token);
    expect(me.body.teamMemberships?.[0]?.effectivePermissions).not.toContain(
      'orders.view',
    );
    const clear = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      owner.token,
      {
        permissionWindows: [],
      },
    );
    expect([200, 201]).toContain(clear.status);
    expect(clear.body.effectivePermissions).toContain('orders.view');
  });

  it('whole-member temporary deny hides the membership; employee cannot grant himself', async () => {
    const self = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      emp.token,
      {
        permissionWindows: [{ code: null, effect: 'allow', endsAt: inHour() }],
        permissions: ['payments.view', 'orders.confirm_payment'],
      },
    );
    expect(self.status).toBe(403);
    const deny = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      owner.token,
      {
        permissionWindows: [{ code: null, effect: 'deny', endsAt: inHour() }],
      },
    );
    expect([200, 201]).toContain(deny.status);
    expect(deny.body.effectiveStatus).toBe('inactive');
    expect(deny.body.effectivePermissions).toEqual([]);
    const me = await req('GET', '/auth/me', emp.token);
    expect(me.body.teamMemberships ?? []).toHaveLength(0);
    const clear = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      owner.token,
      {
        permissionWindows: [],
      },
    );
    expect([200, 201]).toContain(clear.status);
    expect(clear.body.effectiveStatus).toBe('active');
  });

  it('admin-only window code is rejected 400; expired window is dropped', async () => {
    const bad = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      owner.token,
      {
        permissionWindows: [
          { code: 'admin.roles', effect: 'allow', endsAt: inHour() },
        ],
      },
    );
    expect(bad.status).toBe(400);
    const expired = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      owner.token,
      {
        permissionWindows: [
          {
            code: 'payments.view',
            effect: 'allow',
            endsAt: new Date(Date.now() - 3600000).toISOString(),
          },
        ],
      },
    );
    expect([200, 201]).toContain(expired.status);
    expect(expired.body.permissionWindows).toEqual([]);
    expect(expired.body.effectivePermissions).not.toContain('payments.view');
  });
});
