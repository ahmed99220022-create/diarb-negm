// خيارات التاجر على موظفيه (2026-12-15): مدد تفعيل/تعطيل مؤقتة
// لكل صلاحية/للمعضوية، لكل نشاط لوحده، والمنح لصاحب النشاط بس.
// Real HTTP against $API_BASE, seeded synthetic DB.
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(60000);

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
  return { status: res.status, body };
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
    code: (r.body as any).code,
  });
  expect([200, 201]).toContain(v.status);
  return { phone, id: (r.body as any).id, token: (v.body as any).token, name };
}
async function ownerToken() {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(r.status);
  return (r.body as any).token as string;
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
  const vid = (v.body as any).id;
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
    `/subscriptions/receipts/${(sub.body as any).id}/confirm`,
    admin,
    { reason: 'تحقق' },
  );
  expect([200, 201]).toContain(cf.status);
  return vid as string;
}
const inHour = () => new Date(Date.now() + 3600000).toISOString();

describe('vendor employee options — timed windows per activity', () => {
  let owner: any;
  let emp: any;
  let vendorA: string;
  let vendorB: string;
  let memberId: string;

  beforeAll(async () => {
    const admin = await ownerToken();
    const c = await req('GET', '/categories', admin);
    const cats = Object.fromEntries(
      (c.body as any[]).map((x: any) => [x.slug, x.id]),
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
    expect((inv.body as any).permissionWindows).toHaveLength(1);
    const acc = await req(
      'POST',
      `/team-invitations/${(inv.body as any).id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const team = await req('GET', `/vendors/${vendorA}/team`, owner.token);
    const row = ((team.body as any[]) ?? []).find(
      (m: any) => m.userId === emp.id,
    );
    expect(row).toBeTruthy();
    memberId = row.id;
    expect(row.effectivePermissions).toEqual(
      expect.arrayContaining(['orders.view', 'payments.view']),
    );
    expect(row.effectiveStatus).toBe('active');
  });

  it('employee /auth/me shows effective (window) permissions for activity A only', async () => {
    const me = await req('GET', '/auth/me', emp.token);
    expect(me.status).toBe(200);
    const ms = (me.body as any).teamMemberships ?? [];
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
    expect((patch.body as any).effectivePermissions).not.toContain(
      'orders.view',
    );
    const me = await req('GET', '/auth/me', emp.token);
    expect(
      (me.body as any).teamMemberships[0].effectivePermissions,
    ).not.toContain('orders.view');
    const clear = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      owner.token,
      {
        permissionWindows: [],
      },
    );
    expect([200, 201]).toContain(clear.status);
    expect((clear.body as any).effectivePermissions).toContain('orders.view');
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
    expect((deny.body as any).effectiveStatus).toBe('inactive');
    expect((deny.body as any).effectivePermissions).toEqual([]);
    const me = await req('GET', '/auth/me', emp.token);
    expect((me.body as any).teamMemberships ?? []).toHaveLength(0);
    const clear = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberId}`,
      owner.token,
      {
        permissionWindows: [],
      },
    );
    expect([200, 201]).toContain(clear.status);
    expect((clear.body as any).effectiveStatus).toBe('active');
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
    expect((expired.body as any).permissionWindows).toEqual([]);
    expect((expired.body as any).effectivePermissions).not.toContain(
      'payments.view',
    );
  });
});
