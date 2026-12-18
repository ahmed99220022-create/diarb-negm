// Timed option toggles (Ahmed 2026-12-15) — real HTTP against
// $API_BASE, seeded synthetic DB on the worker's own temp PG.
// Covers: vendor employee options (own team only, activity-owner
// only), enable/disable for a duration with live auto-revert,
// hierarchy global > vendor > employee (veto), user scope,
// allowlists, audit. OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  cleared: boolean;
  code: unknown;
  effectiveEnabled: boolean;
  expiresAt: unknown;
  id: string;
  rows: ApiBody;
  scope: string;
  token: string;
  [key: string]: unknown;
}
type Cats = Record<string, unknown>;
interface ApiBodyItem {
  action: string;
  effectiveEnabled: boolean;
  expired: boolean;
  id: string;
  optionKey: string;
  slug: string;
  userId: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}
async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let SEQ = 0;
async function freshUser() {
  SEQ += 1;
  const phone = `015${String(Date.now() % 1000).padStart(3, '0')}${String(SEQ).padStart(5, '0')}`;
  const name = lettersOnlyName(`موظف خيارات ${SEQ} اختبار`);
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
  return { phone, id: r.body.id, token: v.body.token, name };
}

describe('timed option toggles + vendor employee options', () => {
  let admin: string;
  let cats!: Cats;
  let vendorOwner: Awaited<ReturnType<typeof freshUser>>;
  let otherOwner: Awaited<ReturnType<typeof freshUser>>;
  let employee: Awaited<ReturnType<typeof freshUser>>;
  let vendorId: string;
  let memberId: string;
  let productId: string;

  const createProduct = (token: string) =>
    req('POST', `/vendors/${vendorId}/products`, token, {
      description: 'وصف منتج اختبار الخيارات',
      nameAr: 'منتج خيارات',
      categoryId: cats.pharmacies,
      price: 10,
      stock: 5,
      kind: 'product',
    });

  beforeAll(async () => {
    admin = await ownerToken();
    const c = await req('GET', '/categories', admin);
    expect(c.status).toBe(200);
    cats = Object.fromEntries(asArray(c.body).map((x) => [x.slug, x.id]));
    vendorOwner = await freshUser();
    otherOwner = await freshUser();
    employee = await freshUser();
    const v = await req('POST', '/vendors', vendorOwner.token, {
      nameAr: `صيدلية اختبار الخيارات ${Date.now() % 100000}`,
      categoryId: cats.pharmacies,
      phone: vendorOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: 'صيدلية اختبار الخيارات' },
        instapay: 'toggles-test@instapay',
        instapayName: 'صيدلية اختبار الخيارات',
      },
    });
    expect([200, 201]).toContain(v.status);
    vendorId = v.body.id;
    const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
      categoryId: cats.pharmacies,
      revenueModel: 'subscription',
      amountMonthly: 300,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const sub = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/submit-receipt`,
      vendorOwner.token,
      {
        method: 'instapay',
        receiptNumber: `TOG-SUB-${vendorId.slice(0, 8)}`,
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
    const p = await createProduct(vendorOwner.token);
    expect([200, 201]).toContain(p.status);
    productId = p.body.id;
    const inv = await req(
      'POST',
      `/vendors/${vendorId}/team`,
      vendorOwner.token,
      {
        name: employee.name,
        phone: employee.phone,
        role: 'staff',
        permissions: ['products.create'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      employee.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const team = await req(
      'GET',
      `/vendors/${vendorId}/team`,
      vendorOwner.token,
    );
    memberId = (asArray(team.body) ?? []).find(
      (m) => m.userId === employee.id,
    )!.id;
    expect(memberId).toBeTruthy();
  });

  afterAll(async () => {
    // Leave no standing toggle behind on the synthetic DB.
    await req(
      'DELETE',
      '/admin/option-toggles?optionKey=products.create&scope=global',
      admin,
    );
    await req(
      'DELETE',
      `/admin/option-toggles?optionKey=orders.create&scope=user&userId=${employee.id}`,
      admin,
    );
  });

  it('baseline: employee with team products.create creates (201)', async () => {
    expect((await createProduct(employee.token)).status).toBe(201);
  });

  it('vendor disables ONE employee option -> 403; clear -> 201 again', async () => {
    const put = await req(
      'PUT',
      `/vendors/${vendorId}/employee-options`,
      vendorOwner.token,
      {
        optionKey: 'products.create',
        memberId,
        enabled: false,
      },
    );
    expect(put.status).toBe(200);
    expect(put.body.effectiveEnabled).toBe(false);
    expect(put.body.scope).toBe('employee');
    expect((await createProduct(employee.token)).status).toBe(403);
    const list = await req(
      'GET',
      `/vendors/${vendorId}/employee-options`,
      vendorOwner.token,
    );
    expect(list.status).toBe(200);
    expect(
      asArray(list.body).some(
        (r) =>
          r.optionKey === 'products.create' && r.effectiveEnabled === false,
      ),
    ).toBe(true);
    const del = await req(
      'DELETE',
      `/vendors/${vendorId}/employee-options?optionKey=products.create&memberId=${memberId}`,
      vendorOwner.token,
    );
    expect(del.status).toBe(200);
    expect(del.body.cleared).toBe(true);
    expect((await createProduct(employee.token)).status).toBe(201);
  });

  it('disable FOR A DURATION auto-reverts live at expiry', async () => {
    const put = await req(
      'PUT',
      `/vendors/${vendorId}/employee-options`,
      vendorOwner.token,
      {
        optionKey: 'products.create',
        memberId,
        enabled: false,
        expiresAt: new Date(Date.now() + 2500).toISOString(),
      },
    );
    expect(put.status).toBe(200);
    expect(put.body.expiresAt).toBeTruthy();
    expect((await createProduct(employee.token)).status).toBe(403);
    await new Promise((r) => setTimeout(r, 3200));
    expect((await createProduct(employee.token)).status).toBe(201);
    const list = await req(
      'GET',
      `/vendors/${vendorId}/employee-options`,
      vendorOwner.token,
    );
    const row = asArray(list.body).find(
      (r) => r.optionKey === 'products.create',
    )!;
    expect(row.expired).toBe(true);
    expect(row.effectiveEnabled).toBeNull(); // back to inherit
  });

  it('enable FOR A DURATION grants an option the team row lacks, then reverts', async () => {
    const sacrificial = await createProduct(vendorOwner.token);
    const pid = sacrificial.body.id;
    expect(
      (await req('DELETE', `/products/${pid}`, employee.token)).status,
    ).toBe(403);
    // products.delete حساسة وموقوفة افتراضيًا: التفعيل من غير تأكيد
    // صريح من صاحب النشاط = 400، وبالتأكيد = تفعيل مؤقت يشتغل.
    const unconfirmed = await req(
      'PUT',
      `/vendors/${vendorId}/employee-options`,
      vendorOwner.token,
      {
        optionKey: 'products.delete',
        memberId,
        enabled: true,
        durationMinutes: 60,
      },
    );
    expect(unconfirmed.status).toBe(400);
    const put = await req(
      'PUT',
      `/vendors/${vendorId}/employee-options`,
      vendorOwner.token,
      {
        optionKey: 'products.delete',
        memberId,
        enabled: true,
        durationMinutes: 60,
        confirmSensitive: true,
      },
    );
    expect(put.status).toBe(200);
    expect(
      (await req('DELETE', `/products/${pid}`, employee.token)).status,
    ).toBe(200);
    const del = await req(
      'DELETE',
      `/vendors/${vendorId}/employee-options?optionKey=products.delete&memberId=${memberId}`,
      vendorOwner.token,
    );
    expect(del.body.cleared).toBe(true);
  });

  it('vendor-scope disable closes the whole team, not the vendor owner himself', async () => {
    const put = await req(
      'PUT',
      `/vendors/${vendorId}/employee-options`,
      vendorOwner.token,
      {
        optionKey: 'products.create',
        enabled: false,
      },
    );
    expect(put.status).toBe(200);
    expect(put.body.scope).toBe('vendor');
    expect((await createProduct(employee.token)).status).toBe(403);
    expect((await createProduct(vendorOwner.token)).status).toBe(201);
    // Employee enable cannot re-open a vendor veto (vendor > employee).
    await req(
      'PUT',
      `/vendors/${vendorId}/employee-options`,
      vendorOwner.token,
      {
        optionKey: 'products.create',
        memberId,
        enabled: true,
      },
    );
    expect((await createProduct(employee.token)).status).toBe(403);
    await req(
      'DELETE',
      `/vendors/${vendorId}/employee-options?optionKey=products.create`,
      vendorOwner.token,
    );
    await req(
      'DELETE',
      `/vendors/${vendorId}/employee-options?optionKey=products.create&memberId=${memberId}`,
      vendorOwner.token,
    );
    expect((await createProduct(employee.token)).status).toBe(201);
  });

  it('global disable vetoes vendor + employee; platform owner exempt; clear restores', async () => {
    const put = await req('PUT', '/admin/option-toggles', admin, {
      optionKey: 'products.create',
      scope: 'global',
      enabled: false,
      durationMinutes: 60,
    });
    expect(put.status).toBe(200);
    expect((await createProduct(employee.token)).status).toBe(403);
    expect((await createProduct(vendorOwner.token)).status).toBe(403);
    // Owner himself is never locked out of his panel.
    expect((await req('GET', '/admin/option-toggles', admin)).status).toBe(200);
    const del = await req(
      'DELETE',
      '/admin/option-toggles?optionKey=products.create&scope=global',
      admin,
    );
    expect(del.body.cleared).toBe(true);
    expect((await createProduct(employee.token)).status).toBe(201);
  });

  it('user-scope disable vetoes that user only', async () => {
    const put = await req('PUT', '/admin/option-toggles', admin, {
      optionKey: 'orders.create',
      scope: 'user',
      userId: employee.id,
      enabled: false,
    });
    expect(put.status).toBe(200);
    const order = await req('POST', '/orders', employee.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect(order.status).toBe(403);
    await req(
      'DELETE',
      `/admin/option-toggles?optionKey=orders.create&scope=user&userId=${employee.id}`,
      admin,
    );
    const order2 = await req('POST', '/orders', employee.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect(order2.status).not.toBe(403);
  });

  it('scope isolation: other vendor + the employee himself cannot set options; allowlists hold', async () => {
    expect(
      (
        await req(
          'PUT',
          `/vendors/${vendorId}/employee-options`,
          otherOwner.token,
          {
            optionKey: 'products.create',
            memberId,
            enabled: false,
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PUT',
          `/vendors/${vendorId}/employee-options`,
          employee.token,
          {
            optionKey: 'products.create',
            memberId,
            enabled: true,
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PUT',
          `/vendors/${vendorId}/employee-options`,
          vendorOwner.token,
          {
            optionKey: 'admin.config',
            memberId,
            enabled: true,
          },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await req('PUT', '/admin/option-toggles', admin, {
          optionKey: 'admin.config',
          scope: 'employee',
          vendorId,
          userId: employee.id,
          enabled: true,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('PUT', '/admin/option-toggles', admin, {
          optionKey: 'not.a.real.code',
          scope: 'global',
          enabled: false,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req('PUT', '/admin/option-toggles', vendorOwner.token, {
          optionKey: 'products.create',
          scope: 'global',
          enabled: false,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PUT',
          `/vendors/${vendorId}/employee-options`,
          vendorOwner.token,
          {
            optionKey: 'products.create',
            memberId,
            enabled: false,
            durationMinutes: 0,
          },
        )
      ).status,
    ).toBe(400);
  });

  it('writes are audit-logged', async () => {
    const log = await req(
      'GET',
      '/admin/audit-log?action=option_toggle.set&limit=50',
      admin,
    );
    expect(log.status).toBe(200);
    const rows = Array.isArray(log.body) ? log.body : (log.body.rows ?? []);
    expect(asArray(rows).length).toBeGreaterThan(0);
    expect(asArray(rows).some((r) => r.action === 'option_toggle.set')).toBe(
      true,
    );
  });
});
