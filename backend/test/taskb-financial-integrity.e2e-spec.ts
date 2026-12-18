// Task-B financial integrity — HTTP proof on a fresh synthetic seed.
//  - settlement net/sales sub-piastre rejected (DTO + service)
//  - concurrent duplicate budget/category: one winner, Arabic 400
//    losers, never a bare 23505 500
//  - commission cash-paid sub-piastre rejected before any ledger row
// Real HTTP against $API_BASE; OWNER_PASSWORD + SEED_DEFAULT_PASSWORD.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(90000);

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
  return { status: res.status, body: body as Record<string, any> };
}

describe('taskb-financial-integrity (piastre + duplicate races)', () => {
  let owner: string;
  let vendorId: string;
  const stamp = Date.now().toString(36);

  beforeAll(async () => {
    if (!process.env.OWNER_PASSWORD)
      throw new Error('OWNER_PASSWORD env var is required');
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    owner = login.body.token as string;
    const vendors = await req(
      'GET',
      '/vendors?q=' + encodeURIComponent('مطعم الشيف'),
      owner,
    );
    const v = (vendors.body as any[])[0];
    expect(v?.id).toBeTruthy();
    vendorId = v.id;
  });

  it('settlement sub-piastre net/sales rejected, nothing stored', async () => {
    const period = `taskb-${stamp}`;
    const badNet = await req('POST', '/settlements', owner, {
      vendorId,
      period,
      sales: 10,
      refundsAmt: 0,
      net: 0.001,
    });
    expect(badNet.status).toBe(400);
    const badSales = await req('POST', '/settlements', owner, {
      vendorId,
      period,
      sales: 10.005,
      refundsAmt: 0,
      net: 10,
    });
    expect(badSales.status).toBe(400);
    const list = await req('GET', '/settlements', owner);
    expect((list.body as any[]).some((s) => s.period === period)).toBe(false);
  });

  it('concurrent duplicate budgets: one 201, rest Arabic 400, no 500', async () => {
    const cat = await req('POST', '/finance/expense-categories', owner, {
      name: `تصنيف مهمة ب ${stamp}`,
    });
    expect([200, 201]).toContain(cat.status);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', '/finance/budgets', owner, {
          categoryId: cat.body.id,
          month: '2026-12',
          amount: 500,
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 400)).toHaveLength(5);
    expect(statuses.some((s) => s >= 500)).toBe(false);
  });

  it('concurrent duplicate expense categories: one winner, no 500', async () => {
    const name = `تصنيف متزامن ${stamp}`;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', '/finance/expense-categories', owner, { name }),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200 || s === 201)).toHaveLength(1);
    expect(statuses.some((s) => s >= 500)).toBe(false);
  });

  it('commission cash-paid sub-piastre rejected', async () => {
    const r = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/commission-cash-paid`,
      owner,
      {
        amount: 0.001,
        method: 'cash',
      },
    );
    // Route prefix may differ; a 404 here would mean the test is
    // pointed at the wrong path, so fail loudly either way.
    expect(r.status).toBe(400);
  });
});
