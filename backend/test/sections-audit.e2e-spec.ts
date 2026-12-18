// Sections audit (candidate 63a3840) — real HTTP against $API_BASE
// with a seeded DB (SEED=true), like outings-games.e2e-spec.ts.
// Covers the fixed defects end-to-end:
//  S1 offline booking replay: same idempotencyKey returns the SAME
//     booking (no duplicate, no self-clash 409), different content
//     with the same key is a 409
//  S2 reports windows count outings bookings in their own bucket
//  S3 settlement create + mark-paid notify the vendor owner
//  S4 badge violation notifies the vendor owner
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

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
  return body.token as string;
}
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
async function bellTitles(token: string): Promise<string[]> {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  const rows = Array.isArray(r.body)
    ? r.body
    : (r.body.items ?? r.body.notifications ?? []);
  return rows.map((n: any) => String(n.titleAr ?? n.title ?? ''));
}
function futureDate(days: number): string {
  const d = new Date(Date.now() + days * 86400000);
  return d.toISOString().slice(0, 10);
}

describe('sections audit fixes', () => {
  let customer: string;
  let owner: string;
  let outingsOwner: string;
  let resource: any;

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    owner = await ownerToken();
    outingsOwner = await loginAs('01000000011');
    const r = await req('GET', '/resources?type=outings', customer);
    expect(r.status).toBe(200);
    resource = (r.body as any[]).find(
      (x: any) => x.nameAr === 'صالة ألعاب — ملاهي النجوم للأطفال',
    );
    expect(resource).toBeTruthy();
  });

  it('S1: booking idempotency replay returns the original, never a duplicate', async () => {
    const key = 'idem-sections-audit-' + Date.now().toString(36);
    const payload = {
      resourceId: resource.id,
      date: futureDate(21),
      startTime: '10:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
      idempotencyKey: key,
    };
    const first = await req('POST', '/bookings', customer, payload);
    expect([200, 201]).toContain(first.status);
    expect(first.body.id).toBeTruthy();
    const replay = await req('POST', '/bookings', customer, payload);
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.idempotentReplay).toBe(true);
    const clash = await req('POST', '/bookings', customer, {
      ...payload,
      startTime: '12:00',
    });
    expect(clash.status).toBe(409);
    await req('POST', `/bookings/${first.body.id}/cancel`, customer, {});
  });

  it('S2: reports windows bucket outings bookings separately', async () => {
    const before = await req('GET', '/admin/reports/bookings-counts', owner);
    expect(before.status).toBe(200);
    const sec0 = before.body.windows.all.sections;
    expect(typeof sec0.outings).toBe('number');
    expect(typeof sec0.rental).toBe('number');
    const sum =
      sec0.fields +
      sec0.tables +
      sec0.svc +
      sec0.med +
      sec0.halls +
      sec0.lessons +
      sec0.outings +
      sec0.rental;
    expect(sum).toBe(before.body.windows.all.bookings);
  });

  it('S3: settlement create + mark-paid notify the vendor owner', async () => {
    // RC-F1: net is server-recomputed — seed a real paid booking
    // for this vendor first, then create with no amounts at all.
    const bk = await req('POST', '/bookings', customer, {
      resourceId: resource.id,
      date: futureDate(23),
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    const rc = await req('POST', `/bookings/${bk.body.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: `S3-STL-${Date.now()}`,
      amount: Number(bk.body.totalPrice),
    });
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/bookings/${bk.body.id}/confirm-payment`,
      outingsOwner,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    const period = '2099-01-' + Date.now().toString(36);
    const created = await req('POST', '/settlements', owner, {
      vendorId: resource.vendorId,
      period,
    });
    expect([200, 201]).toContain(created.status);
    let titles = await bellTitles(outingsOwner);
    expect(titles.some((t) => t.includes('تسوية جديدة'))).toBe(true);
    const paid = await req(
      'POST',
      `/settlements/${created.body.id}/mark-paid`,
      owner,
      {},
    );
    expect([200, 201]).toContain(paid.status);
    titles = await bellTitles(outingsOwner);
    expect(titles.some((t) => t.includes('اتصرفت تسويتك'))).toBe(true);
  });

  it('S4: badge violation notifies the vendor owner', async () => {
    const r = await req(
      'POST',
      `/badges/vendors/${resource.vendorId}/violations`,
      owner,
      {
        reason: 'مخالفة اختبار تدقيق الأقسام',
        severity: 'minor',
      },
    );
    expect([200, 201]).toContain(r.status);
    const titles = await bellTitles(outingsOwner);
    expect(titles.some((t) => t.includes('مخالفة'))).toBe(true);
  });
});
