// خيارات موظف النشاط بمدة (أحمد 2026-12-15) — Real HTTP against
// $API_BASE (default http://localhost:3000), seeded DB.
// OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env. No sleeps: expiry is
// proven with stored past/future windows.
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  after: unknown;
  amount: number;
  approveBody: ApiRow;
  before: unknown;
  body: string;
  booking: ApiRow;
  categorySlug: string;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  details: ApiRow;
  doctor: ApiRow;
  effectivePermissions: string[];
  effectiveStatus: string;
  employee: ApiRow;
  endsAt: string;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  labelAr: string;
  length: number;
  moneySensitive: boolean;
  name: string;
  options: ApiRow[];
  orange: string;
  order: ApiRow;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  permissions: string[];
  permissionWindows: ApiRow[];
  pharmacies: unknown;
  phone: string;
  product: ApiRow;
  productId: string;
  refund: ApiRow;
  refundRequestId: string;
  slug: string;
  startsAt: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  token: string;
  user: ApiRow;
  userId: string;
  vendor: ApiRow;
  vendorId: string;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
  window: ApiRow;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function asRow(value: unknown): ApiRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ApiRow)
    : ({} as ApiRow);
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body: body };
}
const H = 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const activeWin = (code: string | null, effect: string) => ({
  code,
  effect,
  startsAt: iso(-H),
  endsAt: iso(H),
});

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}
async function loginAs(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let SEQ = 0;
async function freshUser(): Promise<ApiRow> {
  SEQ += 1;
  const phone = `015${String(Date.now() % 1000).padStart(3, '0')}${String(50000 + SEQ).slice(-5)}`;
  const name = lettersOnlyName(`موظف نوافذ ${SEQ} اختبار مدة`);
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
    id: r.body.id,
    token: v.body.token,
    name,
  } as ApiRow;
}
async function makeVendor(
  owner: { token: string },
  name: string,
  cats: Record<string, string>,
  admin: string,
) {
  const v = await req('POST', '/vendors', owner.token, {
    nameAr: name,
    categoryId: cats.pharmacies,
    phone: '01000000003',
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
    paymentDetails: {
      wallets: { vodafone: '01044444444' },
      walletNames: { vodafone: name },
      instapay: 'windows@instapay',
      instapayName: name,
    },
  });
  expect([200, 201]).toContain(v.status);
  const vid = v.body.id;
  const ap = await req('POST', `/vendors/${vid}/approve`, admin, {
    categoryId: cats.pharmacies,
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
      receiptNumber: `WIN-SUB-${vid.slice(0, 8)}`,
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
  const p = await req('POST', `/vendors/${vid}/products`, owner.token, {
    description: 'وصف منتج اختبار',
    nameAr: 'فيتامين نوافذ',
    categoryId: cats.pharmacies,
    price: 60,
    stock: 50,
    kind: 'product',
  });
  expect([200, 201]).toContain(p.status);
  return { id: vid, productId: p.body.id };
}
async function addMember(
  ownerTok: string,
  vendorId: string,
  member: { id: string; token: string; name: string; phone: string },
  permissions: string[],
  permissionWindows?: unknown[],
) {
  const inv = await req('POST', `/vendors/${vendorId}/team`, ownerTok, {
    name: member.name,
    phone: member.phone,
    role: 'staff',
    permissions,
    ...(permissionWindows ? { permissionWindows } : {}),
  });
  expect([200, 201]).toContain(inv.status);
  expect(inv.body.status).toBe('pending');
  const acc = await req(
    'POST',
    `/team-invitations/${inv.body.id}/accept`,
    member.token,
    {},
  );
  expect([200, 201]).toContain(acc.status);
  const team = await req('GET', `/vendors/${vendorId}/team`, ownerTok);
  const row = mustRow(
    asRows(asRows(team.body)).find((m: ApiRow) => m.userId === member.id),
  );
  expect(row).toBeTruthy();
  return row;
}
async function paidOrder(
  customerTok: string,
  vendor: { id: string; productId: string },
  ownerTok: string,
) {
  const o = await req('POST', '/orders', customerTok, {
    vendorId: vendor.id,
    items: [{ productId: vendor.productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'instapay',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(o.status);
  const rc = await req('POST', `/orders/${o.body.id}/receipt`, customerTok, {
    method: 'instapay',
    receiptNumber: `WIN-RC-${o.body.id.slice(0, 8)}`,
    amount: 60,
  });
  expect([200, 201]).toContain(rc.status);
  const cf = await req(
    'POST',
    `/orders/${o.body.id}/confirm-payment`,
    ownerTok,
    {},
  );
  expect([200, 201]).toContain(cf.status);
  return o.body;
}

describe('vendor team timed permission windows', () => {
  let admin: string;
  let customer: string;
  let cats: Record<string, string>;
  let ownerA: ApiRow;
  let ownerB: ApiRow;
  let vendorA: { id: string; productId: string };
  let vendorB: { id: string; productId: string };
  let orderA: ApiRow;
  let m: ApiRow;
  let mRowId: string;

  beforeAll(async () => {
    admin = await ownerToken();
    customer = await loginAs('01000000003');
    const c = await req('GET', '/categories', customer);
    cats = Object.fromEntries(
      asRows(asRows(c.body)).map((x: ApiRow) => [x.slug, x.id] as const),
    );
    ownerA = await freshUser();
    ownerB = await freshUser();
    vendorA = await makeVendor(ownerA, 'صيدلية نوافذ أ', cats, admin);
    vendorB = await makeVendor(ownerB, 'صيدلية نوافذ ب', cats, admin);
    orderA = await paidOrder(customer, vendorA, ownerA.token);
    m = await freshUser();
    const row = await addMember(ownerA.token, vendorA.id, m, [
      'orders.view',
      'payments.view',
    ]);
    mRowId = row.id;
    expect(row.effectiveStatus).toBe('active');
    expect(row.effectivePermissions).toEqual(
      expect.arrayContaining(['orders.view', 'payments.view']),
    );
    expect(row.permissionWindows).toEqual([]);
  });

  it('catalogue is activity-specific with Arabic labels and money flags', async () => {
    const cat = await req(
      'GET',
      `/vendors/${vendorA.id}/team/permission-options`,
      ownerA.token,
    );
    expect(cat.status).toBe(200);
    expect(cat.body.categorySlug).toBe('pharmacies');
    const byCode = Object.fromEntries(
      cat.body.options.map((o: ApiRow) => [o.code, o] as const),
    );
    expect(byCode['payments.view'].moneySensitive).toBe(true);
    expect(byCode['payments.view'].labelAr).toMatch(/[\u0600-\u06FF]/);
    expect(byCode['orders.view']).toBeTruthy();
    expect(byCode['deliveries.accept']).toBeUndefined();
    expect(byCode['hall-pricing.manage']).toBeUndefined();
  });

  it('only the activity owner sets windows: employee, team manager, other owner, platform owner all 403', async () => {
    const mgr = await freshUser();
    await addMember(ownerA.token, vendorA.id, mgr, ['vendor_team.manage']);
    for (const tok of [m.token, mgr.token, ownerB.token, admin]) {
      const r = await req(
        'POST',
        `/vendors/${vendorA.id}/team/${mRowId}/windows`,
        tok,
        activeWin('products.create', 'allow'),
      );
      expect(r.status).toBe(403);
    }
  });

  it('validation: platform-only code, identity fields, inverted, >366d, overlap; refunds.execute window grantable', async () => {
    for (const bad of [
      activeWin('admin.users', 'allow'),
      { ...activeWin('orders.view', 'allow'), id: 'mine' },
      { ...activeWin('orders.view', 'allow'), createdBy: m.id },
      {
        code: 'orders.view',
        effect: 'allow',
        startsAt: iso(H),
        endsAt: iso(-H),
      },
      {
        code: 'orders.view',
        effect: 'allow',
        startsAt: iso(0),
        endsAt: iso(367 * 24 * H),
      },
      { code: 'orders.view', effect: 'maybe', endsAt: iso(H) },
      { code: 'orders.view', effect: 'allow' },
    ]) {
      const r = await req(
        'POST',
        `/vendors/${vendorA.id}/team/${mRowId}/windows`,
        ownerA.token,
        bad,
      );
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).toMatch(/[\u0600-\u06FF]/);
    }
    // Ahmed 2026-12-15: vendor may grant ANY permission to his own
    // employee — refunds.execute timed allow is accepted (scoped to
    // this activity), unlike platform-only admin.users above.
    const refundWin = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      {
        code: 'refunds.execute',
        effect: 'allow',
        startsAt: iso(5 * H),
        endsAt: iso(6 * H),
      },
    );
    expect([200, 201]).toContain(refundWin.status);
    const delRefundWin = await req(
      'DELETE',
      `/vendors/${vendorA.id}/team/${mRowId}/windows/${refundWin.body.window.id}`,
      ownerA.token,
    );
    expect([200, 201]).toContain(delRefundWin.status);
    const futureDeny = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      {
        code: 'orders.view',
        effect: 'deny',
        startsAt: iso(2 * H),
        endsAt: iso(3 * H),
      },
    );
    expect([200, 201]).toContain(futureDeny.status);
    const overlap = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      {
        code: 'orders.view',
        effect: 'allow',
        startsAt: iso(2 * H),
        endsAt: iso(4 * H),
      },
    );
    expect(overlap.status).toBe(400);
    // future window does not bite yet
    expect((await req('GET', `/orders/${orderA.id}`, m.token)).status).toBe(
      200,
    );
    const del = await req(
      'DELETE',
      `/vendors/${vendorA.id}/team/${mRowId}/windows/${futureDeny.body.window.id}`,
      ownerA.token,
    );
    expect([200, 201]).toContain(del.status);
  });

  it('temporary allow grants, deleting it revokes, past window grants nothing', async () => {
    const mk = () =>
      req('POST', `/vendors/${vendorA.id}/products`, m.token, {
        description: 'وصف',
        nameAr: 'منتج موظف مؤقت',
        categoryId: cats.pharmacies,
        price: 10,
        stock: 1,
        kind: 'product',
      });
    expect((await mk()).status).toBe(403);
    const allow = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      activeWin('products.create', 'allow'),
    );
    expect([200, 201]).toContain(allow.status);
    expect(allow.body.effectivePermissions).toContain('products.create');
    expect((await mk()).status).toBeLessThan(300);
    const del = await req(
      'DELETE',
      `/vendors/${vendorA.id}/team/${mRowId}/windows/${allow.body.window.id}`,
      ownerA.token,
    );
    expect([200, 201]).toContain(del.status);
    expect((await mk()).status).toBe(403);
    // expired allow stored in the past: no grant, not shown as visible
    const past = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      {
        code: 'products.create',
        effect: 'allow',
        startsAt: iso(-2 * H),
        endsAt: iso(-H),
      },
    );
    expect([200, 201]).toContain(past.status);
    expect((await mk()).status).toBe(403);
    const team = await req('GET', `/vendors/${vendorA.id}/team`, ownerA.token);
    const row = mustRow(
      asRows(asRows(team.body)).find((x: ApiRow) => x.id === mRowId),
    );
    expect(
      row.permissionWindows.some((w: ApiRow) => w.id === past.body.window.id),
    ).toBe(false);
  });

  it('temporary deny closes payments/reports/subscription ledger, delete restores', async () => {
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, m.token))
        .status,
    ).toBe(200);
    expect(
      (await req('GET', `/subscriptions/vendor/${vendorA.id}`, m.token)).status,
    ).toBe(200);
    expect(
      (
        await req(
          'GET',
          `/finance/vendor-account?vendorId=${vendorA.id}`,
          m.token,
        )
      ).status,
    ).toBe(200);
    const deny = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      activeWin('payments.view', 'deny'),
    );
    expect([200, 201]).toContain(deny.status);
    expect(deny.body.effectivePermissions).not.toContain('payments.view');
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, m.token))
        .status,
    ).toBe(403);
    expect(
      (await req('GET', `/subscriptions/vendor/${vendorA.id}`, m.token)).status,
    ).toBe(403);
    expect(
      (
        await req(
          'GET',
          `/finance/vendor-account?vendorId=${vendorA.id}`,
          m.token,
        )
      ).status,
    ).toBe(403);
    // orders still work: deny is per-option
    expect((await req('GET', `/orders/${orderA.id}`, m.token)).status).toBe(
      200,
    );
    const me = await req('GET', '/auth/me', m.token);
    const membership = mustRow(
      (me.body.teamMemberships ?? []).find(
        (x: ApiRow) => x.vendorId === vendorA.id,
      ),
    );
    expect(membership).toBeTruthy();
    expect(membership.effectivePermissions).not.toContain('payments.view');
    expect(
      membership.permissionWindows.some(
        (w: ApiRow) => w.id === deny.body.window.id,
      ),
    ).toBe(true);
    const del = await req(
      'DELETE',
      `/vendors/${vendorA.id}/team/${mRowId}/windows/${deny.body.window.id}`,
      ownerA.token,
    );
    expect([200, 201]).toContain(del.status);
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, m.token))
        .status,
    ).toBe(200);
  });

  it('whole-member deny disables, whole-member allow re-enables an inactive member', async () => {
    const deny = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      activeWin(null, 'deny'),
    );
    expect([200, 201]).toContain(deny.status);
    expect(deny.body.effectiveStatus).toBe('inactive');
    expect((await req('GET', `/orders/${orderA.id}`, m.token)).status).toBe(
      403,
    );
    const meOff = await req('GET', '/auth/me', m.token);
    expect(
      (meOff.body.teamMemberships ?? []).some(
        (x: ApiRow) => x.vendorId === vendorA.id,
      ),
    ).toBe(false);
    await req(
      'DELETE',
      `/vendors/${vendorA.id}/team/${mRowId}/windows/${deny.body.window.id}`,
      ownerA.token,
    );
    expect((await req('GET', `/orders/${orderA.id}`, m.token)).status).toBe(
      200,
    );
    // garbage status is rejected, never stored
    const garbage = await req(
      'PATCH',
      `/vendors/${vendorA.id}/team/${mRowId}`,
      ownerA.token,
      { status: 'garbage' },
    );
    expect(garbage.status).toBe(400);
    const off = await req(
      'PATCH',
      `/vendors/${vendorA.id}/team/${mRowId}`,
      ownerA.token,
      { status: 'inactive' },
    );
    expect([200, 201]).toContain(off.status);
    expect((await req('GET', `/orders/${orderA.id}`, m.token)).status).toBe(
      403,
    );
    const allow = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      activeWin(null, 'allow'),
    );
    expect([200, 201]).toContain(allow.status);
    expect(allow.body.effectiveStatus).toBe('active');
    expect((await req('GET', `/orders/${orderA.id}`, m.token)).status).toBe(
      200,
    );
    await req(
      'DELETE',
      `/vendors/${vendorA.id}/team/${mRowId}/windows/${allow.body.window.id}`,
      ownerA.token,
    );
    expect((await req('GET', `/orders/${orderA.id}`, m.token)).status).toBe(
      403,
    );
    await req('PATCH', `/vendors/${vendorA.id}/team/${mRowId}`, ownerA.token, {
      status: 'active',
    });
    expect((await req('GET', `/orders/${orderA.id}`, m.token)).status).toBe(
      200,
    );
  });

  it('cross-vendor isolation: deny at A does not touch membership at B', async () => {
    await addMember(ownerB.token, vendorB.id, m, ['payments.view']);
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorB.id}`, m.token))
        .status,
    ).toBe(200);
    const deny = await req(
      'POST',
      `/vendors/${vendorA.id}/team/${mRowId}/windows`,
      ownerA.token,
      activeWin('payments.view', 'deny'),
    );
    expect([200, 201]).toContain(deny.status);
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, m.token))
        .status,
    ).toBe(403);
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorB.id}`, m.token))
        .status,
    ).toBe(200);
    await req(
      'DELETE',
      `/vendors/${vendorA.id}/team/${mRowId}/windows/${deny.body.window.id}`,
      ownerA.token,
    );
  });

  it('invitation windows: pending grants nothing, accept copies them', async () => {
    const inv3 = await freshUser();
    const inv = await req('POST', `/vendors/${vendorA.id}/team`, ownerA.token, {
      name: inv3.name,
      phone: inv3.phone,
      role: 'staff',
      permissions: ['orders.view'],
      permissionWindows: [
        activeWin('orders.view', 'deny'),
        activeWin('payments.view', 'allow'),
      ],
    });
    expect([200, 201]).toContain(inv.status);
    expect(inv.body.permissionWindows).toHaveLength(2);
    expect((await req('GET', `/orders/${orderA.id}`, inv3.token)).status).toBe(
      403,
    );
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, inv3.token))
        .status,
    ).toBe(403);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      inv3.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    expect((await req('GET', `/orders/${orderA.id}`, inv3.token)).status).toBe(
      403,
    );
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, inv3.token))
        .status,
    ).toBe(200);
    const team = await req('GET', `/vendors/${vendorA.id}/team`, ownerA.token);
    const row = mustRow(
      asRows(asRows(team.body)).find((x: ApiRow) => x.userId === inv3.id),
    );
    expect(row.effectivePermissions).toContain('payments.view');
    expect(row.effectivePermissions).not.toContain('orders.view');
    expect(row.permissionWindows).toHaveLength(2);
  });

  it('audit rows carry before/after for window create/delete, update, invitation cancel', async () => {
    const inv4 = await freshUser();
    const inv = await req('POST', `/vendors/${vendorA.id}/team`, ownerA.token, {
      name: inv4.name,
      phone: inv4.phone,
      role: 'staff',
      permissions: [],
    });
    expect([200, 201]).toContain(inv.status);
    const cancel = await req(
      'DELETE',
      `/vendors/${vendorA.id}/team-invitations/${inv.body.id}`,
      ownerA.token,
    );
    expect([200, 201]).toContain(cancel.status);
    for (const action of [
      'vendor_team.window_created',
      'vendor_team.window_deleted',
      'vendor_team.member_updated',
      'vendor_team.invitation_cancelled',
    ]) {
      const log = await req(
        'GET',
        `/admin/audit-log?action=${action}&limit=50`,
        admin,
      );
      expect(log.status).toBe(200);
      const rows = asRows(asRows(log.body)).filter((r: ApiRow) =>
        JSON.stringify(r.details ?? {}).includes(vendorA.id),
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0].details.before).toBeDefined();
      expect(rows[0].details.after).toBeDefined();
    }
  });

  it('self-dealing: employee cannot staff-cancel or cash-hold his OWN paid order/refund', async () => {
    const s = await freshUser();
    await addMember(ownerA.token, vendorA.id, s, [
      'orders.view',
      'orders.cancel',
      'orders.update_status',
      'refunds.cash_proof',
    ]);
    const own = await paidOrder(s.token, vendorA, ownerA.token);
    const patch = await req('PATCH', `/orders/${own.id}/status`, s.token, {
      status: 'cancelled',
      reason: 'اختبار تعارض مصالح',
    });
    expect(patch.status).toBe(403);
    const cancel = await req('POST', `/orders/${own.id}/cancel`, s.token, {
      reason: 'إلغاء كعميل',
    });
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.refund.amount).toBeGreaterThan(0);
    // customer path: refund is NOT auto-approved for himself
    expect(cancel.body.refund.status).not.toBe('approved');
    const refundId = cancel.body.refund.refundRequestId;
    expect(refundId).toBeTruthy();
    const approve = await req(
      'POST',
      `/refunds/${refundId}/approve`,
      admin,
      {},
    );
    expect([200, 201]).toContain(approve.status);
    const hold = await req(
      'POST',
      `/refunds/${refundId}/cash-hold`,
      s.token,
      {},
    );
    expect(hold.status).toBe(403);
    const ownerHold = await req(
      'POST',
      `/refunds/${refundId}/cash-hold`,
      ownerA.token,
      {},
    );
    expect([200, 201]).toContain(ownerHold.status);
  });

  it('concurrency: PATCH permissions + POST deny window both survive (audit §10)', async () => {
    // التعديل والنافذة على نفس الصف في نفس اللحظة: القفل يسلّسلهما
    // فلا المنع يتمسح (fail-open) ولا تعديل الصلاحيات يضيع.
    const [patch, deny] = await Promise.all([
      req('PATCH', `/vendors/${vendorA.id}/team/${mRowId}`, ownerA.token, {
        permissions: ['orders.view', 'payments.view', 'products.view'],
      }),
      req(
        'POST',
        `/vendors/${vendorA.id}/team/${mRowId}/windows`,
        ownerA.token,
        activeWin('payments.view', 'deny'),
      ),
    ]);
    expect([200, 201]).toContain(patch.status);
    expect([200, 201]).toContain(deny.status);
    const team = await req('GET', `/vendors/${vendorA.id}/team`, ownerA.token);
    const row = mustRow(
      asRows(asRows(team.body)).find((x: ApiRow) => x.id === mRowId),
    );
    expect(row.permissions).toEqual(
      expect.arrayContaining(['orders.view', 'payments.view', 'products.view']),
    );
    expect(
      row.permissionWindows.some(
        (w: ApiRow) => w.id === asRow(deny.body).window.id,
      ),
    ).toBe(true);
    expect(row.effectivePermissions).not.toContain('payments.view');
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, m.token))
        .status,
    ).toBe(403);
    // إعادة دعوة عضو عليه منع سارٍ مرفوضة ولا تمسح المنع (§5)
    const reinvite = await req(
      'POST',
      `/vendors/${vendorA.id}/team`,
      ownerA.token,
      {
        name: m.name,
        phone: m.phone,
        role: 'staff',
        permissions: ['payments.view'],
      },
    );
    expect(reinvite.status).toBe(409);
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, m.token))
        .status,
    ).toBe(403);
    const del = await req(
      'DELETE',
      `/vendors/${vendorA.id}/team/${mRowId}/windows/${asRow(deny.body).window.id}`,
      ownerA.token,
    );
    expect([200, 201]).toContain(del.status);
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendorA.id}`, m.token))
        .status,
    ).toBe(200);
  });

  it('invitation window duration runs from accept, not from invite (audit §5)', async () => {
    const invUser = await freshUser();
    // نافذة طولها ساعتين بدأت قبل الدعوة بساعة: لو الساعة من
    // الدعوة لانتهت بعد ساعة من القبول؛ من القبول تنتهي بعد ساعتين.
    const inv = await req('POST', `/vendors/${vendorA.id}/team`, ownerA.token, {
      name: invUser.name,
      phone: invUser.phone,
      role: 'staff',
      permissions: ['orders.view'],
      permissionWindows: [activeWin('payments.view', 'allow')],
    });
    expect([200, 201]).toContain(inv.status);
    // المدعو يشوف المعروض عليه قبل القبول
    const mine = await req('GET', '/team-invitations/mine', invUser.token);
    const card = mustRow(
      asRows(asRows(mine.body)).find((x: ApiRow) => x.id === inv.body.id),
    );
    expect(card.permissions).toContain('orders.view');
    expect(card.permissionWindows).toHaveLength(1);
    const beforeAccept = Date.now();
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      invUser.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const team = await req('GET', `/vendors/${vendorA.id}/team`, ownerA.token);
    const row = mustRow(
      asRows(asRows(team.body)).find((x: ApiRow) => x.userId === invUser.id),
    );
    const w = mustRow(
      row.permissionWindows.find((x: ApiRow) => x.code === 'payments.view'),
    );
    expect(w).toBeTruthy();
    expect(Date.parse(w.startsAt)).toBeGreaterThanOrEqual(beforeAccept - 5000);
    // هامش ثانية واحدة: الخادم يحسب البداية والنهاية بقراءتين منفصلتين
    // للساعة، ففرق 1ms ظهر فعليًا في CircleCI ولا يغيّر معنى الساعتين.
    const windowMs = Date.parse(w.endsAt) - Date.parse(w.startsAt);
    expect(windowMs).toBeGreaterThanOrEqual(2 * H - 1000);
    expect(windowMs).toBeLessThanOrEqual(2 * H + 1000);
    expect(
      (
        await req(
          'GET',
          `/payments/vendor?vendorId=${vendorA.id}`,
          invUser.token,
        )
      ).status,
    ).toBe(200);
  });
});
