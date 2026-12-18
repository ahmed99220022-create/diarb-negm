// Owner-configurable subscription grace period + 0-EGP rule (2026-12-08).
//
// Tests the REAL built API over HTTP (http://localhost:3000 by
// default, or $API_BASE) — the same surface the published app talks
// to. The local API must be running first (run-all.sh boots it, like
// test-e2e.py requires). Same pattern as fix-gaps.e2e-spec.ts:
// OWNER_PASSWORD + SEED_DEFAULT_PASSWORD come from env vars (R35
// D-40 — never a hardcoded literal).
//
// 1. Config surface: the seed plants subscription_grace_days {days: 7};
//    the owner sets 15 / 0 / 60 and reads them back; invalid shapes
//    (61, -1, 7.5, string, missing days) are 400 and change nothing;
//    a non-owner is 403.
// 2. Live daily job: an unpaid vendor on the current Cairo day is
//    suspended iff the day is past the grace (date-relative — the
//    job's own report.date gives the Cairo day, so the spec holds on
//    any day of the month); a 0-EGP vendor is NEVER suspended, even
//    with grace 0.
//
// The live-job runs go to API_BASE_FAIL (the second seeded DB the
// harness boots — no other named jest spec uses it, and
// app.e2e-spec gets its own fresh DBs), so suspending the seeds
// there cannot disturb later specs. Every vendor a job run suspends
// is reactivated in finally; the grace is reset to 7 in afterAll.
// (Reactivation grants a 7-day grace by design — R43 — so the
// restored seeds stay open while they pay; the ledger is untouched.)

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  code: string;
  date: string;
  days: number;
  id: string;
  key: string;
  slug: string;
  status: string;
  sub: string;
  subscriptionOwedAmount: number;
  subscriptionOwedMonths: number;
  suspended: ApiBody[];
  token: string;
  value: ApiBody;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
const FAIL_BASE = process.env.API_BASE_FAIL || BASE;

async function get(path: string, token?: string, base: string = BASE) {
  const res = await fetch(base + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
  base: string = BASE,
) {
  const res = await fetch(base + path, {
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

const ownerTokens = new Map<string, string>();
async function ownerToken(base: string = BASE): Promise<string> {
  const cached = ownerTokens.get(base);
  if (cached) return cached;
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req(
    'POST',
    '/auth/login',
    undefined,
    {
      phone: '01000000000',
      password: ownerPassword,
    },
    base,
  );
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  ownerTokens.set(base, body.token);
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer(base: string = BASE) {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req(
    'POST',
    '/auth/register',
    undefined,
    {
      phone,
      password: 'TestPass2026!',
      fullName: 'GRACE test user عام',
    },
    base,
  );
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req(
    'POST',
    '/auth/verify-phone',
    undefined,
    { phone, code: body.code },
    base,
  );
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { phone, token: v.body.token };
}

/** The user id of a JWT (its `sub` claim) — the vendor owner id for POST /vendors/owner. */
function userIdOf(token: string): string {
  const payload = JSON.parse(
    Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
  ) as { sub: string };
  return String(payload.sub);
}

async function getGraceDays(
  token: string,
  base: string = BASE,
): Promise<number | null> {
  const cfg = await get('/admin/config', token, base);
  expect(cfg.status).toBe(200);
  const row = (cfg.body as unknown as ApiBody[]).find(
    (r: ApiBody) => r.key === 'subscription_grace_days',
  )!;
  return row ? Number(row.value?.days) : null;
}

async function setGraceDays(token: string, days: unknown, base: string = BASE) {
  return req(
    'POST',
    '/admin/config',
    token,
    { key: 'subscription_grace_days', value: { days } },
    base,
  );
}

/** A valid grace write: Nest's POST default is 201 (a fresh row) and
 *  the update path returns 200 — accept either. */
async function setGraceDaysOk(
  token: string,
  days: number,
  base: string = BASE,
) {
  const r = await setGraceDays(token, days, base);
  expect([200, 201]).toContain(r.status);
}

async function runDailyJob(token: string, base: string = BASE) {
  const r = await req(
    'POST',
    '/subscriptions/admin/run-daily-job',
    token,
    {},
    base,
  );
  expect([200, 201]).toContain(r.status);
  return r.body;
}

async function reactivate(
  token: string,
  vendorId: string,
  base: string = BASE,
) {
  const r = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/reactivate`,
    token,
    {},
    base,
  );
  expect([200, 201]).toContain(r.status);
  return r.body;
}

/** The vendor's own state: vendor status + ledger-derived debt
 *  (GET /vendors/:id, owner full read — subscriptionOwedMonths /
 *  subscriptionOwedAmount). This is the read the owner panel itself
 *  uses, and unlike GET /subscriptions/admin/dues it lists a 0-EGP
 *  vendor too (the dues endpoint only returns `overdue` rows). */
async function vendorState(
  token: string,
  vendorId: string,
  base: string = BASE,
): Promise<ApiBody> {
  const v = await get(`/vendors/${vendorId}`, token, base);
  expect(v.status).toBe(200);
  return v.body;
}

async function makeProbeVendor(
  token: string,
  ownerId: string,
  tag: string,
  amountMonthly: number,
  base: string = BASE,
): Promise<string> {
  const cats = await get('/categories', undefined, base);
  expect(cats.status).toBe(200);
  const rest = (cats.body as unknown as ApiBody[]).find(
    (c: ApiBody) => c.slug === 'restaurants',
  )!;
  expect(rest).toBeTruthy();
  const name = `نشاط اختبار المهلة ${tag} ` + Date.now();
  const { status, body } = await req(
    'POST',
    '/vendors/owner',
    token,
    {
      nameAr: name,
      categoryId: rest.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      ownerId,
      amountMonthly,
      lat: 30.751545,
      lng: 31.457491,
    },
    base,
  );
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body.id;
}

describe('GRACE-1 — config surface (owner-only, validated)', () => {
  it('seeded default is 7 days; owner sets 15 / 0 / 60; invalid rejected; customer 403', async () => {
    const admin = await ownerToken();
    try {
      expect(await getGraceDays(admin)).toBe(7);

      await setGraceDaysOk(admin, 15);
      expect(await getGraceDays(admin)).toBe(15);
      await setGraceDaysOk(admin, 0);
      expect(await getGraceDays(admin)).toBe(0);
      await setGraceDaysOk(admin, 60);
      expect(await getGraceDays(admin)).toBe(60);

      // Invalid shapes are 400 and change nothing.
      for (const bad of [61, -1, 7.5, '15', null]) {
        expect((await setGraceDays(admin, bad)).status).toBe(400);
      }
      expect(
        (
          await req('POST', '/admin/config', admin, {
            key: 'subscription_grace_days',
            value: {},
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req('POST', '/admin/config', admin, {
            key: 'subscription_grace_days',
            value: '15',
          })
        ).status,
      ).toBe(400);
      expect(await getGraceDays(admin)).toBe(60);

      const customer = await freshCustomer();
      expect((await setGraceDays(customer.token, 10)).status).toBe(403);
      expect(await getGraceDays(admin)).toBe(60);
    } finally {
      await setGraceDaysOk(admin, 7);
      expect(await getGraceDays(admin)).toBe(7);
    }
  });
});

describe('GRACE-2 — daily job honours the grace + the 0-EGP rule (live, fail DB)', () => {
  let adminFail: string;
  let zeroVendorId: string;

  beforeAll(async () => {
    adminFail = await ownerToken(FAIL_BASE);
    const merchant = await freshCustomer(FAIL_BASE);
    const ownerId = userIdOf(merchant.token);
    // The 0-EGP probe: a vendor whose subscription is 0 EGP. He owes
    // the current month (owedMonths 1) but nothing is payable
    // (owedAmount 0) — the payment flow ignores zero amounts, so he
    // could never clear the debt; he must never be suspended for it.
    zeroVendorId = await makeProbeVendor(
      adminFail,
      ownerId,
      'صفر',
      0,
      FAIL_BASE,
    );
    const zeroState = await vendorState(adminFail, zeroVendorId, FAIL_BASE);
    // قاعدة الصفر: اشتراك 0 جنيه لا يستحق شهورًا ولا مبلغًا (لا مطالبة أصلًا).
    expect(Number(zeroState.subscriptionOwedMonths)).toBe(0);
    expect(Number(zeroState.subscriptionOwedAmount)).toBe(0);
  });

  afterAll(async () => {
    // Leave the grace at the 7-day default on both DBs.
    try {
      await setGraceDaysOk(adminFail, 7, FAIL_BASE);
    } catch {
      /* best effort */
    }
    try {
      const a = await ownerToken();
      await setGraceDaysOk(a, 7);
    } catch {
      /* best effort */
    }
  });

  it('grace 60: nothing suspends — the Cairo day (<= 31) never passes it', async () => {
    const probeId = await makeProbeVendor(
      adminFail,
      userIdOf((await freshCustomer(FAIL_BASE)).token),
      'ستين',
      300,
      FAIL_BASE,
    );
    expect(
      Number(
        (await vendorState(adminFail, probeId, FAIL_BASE))
          .subscriptionOwedAmount,
      ),
    ).toBe(300);
    try {
      await setGraceDaysOk(adminFail, 60, FAIL_BASE);
      const report = await runDailyJob(adminFail, FAIL_BASE);
      const day = Number(String(report.date).slice(8));
      expect(day).toBeGreaterThan(0);
      expect(report.suspended).toEqual([]);
      expect((await vendorState(adminFail, probeId, FAIL_BASE)).status).toBe(
        'approved',
      );
      expect(
        (await vendorState(adminFail, zeroVendorId, FAIL_BASE)).status,
      ).toBe('approved');
    } finally {
      await setGraceDaysOk(adminFail, 7, FAIL_BASE);
    }
  });

  it('grace 15: a probe started TODAY never suspends (finance #26 grace runs from obligation start, not the calendar); the 0-EGP vendor never does', async () => {
    const probeId = await makeProbeVendor(
      adminFail,
      userIdOf((await freshCustomer(FAIL_BASE)).token),
      'خمستاشر',
      300,
      FAIL_BASE,
    );
    let suspendedIds: string[] = [];
    try {
      await setGraceDaysOk(adminFail, 15, FAIL_BASE);
      const report = await runDailyJob(adminFail, FAIL_BASE);
      // Finance #26 superseded the pure day-of-month rule this case
      // originally asserted (suspend iff Cairo day > 15): the probe's
      // obligation started today, so its 15-day grace ends 15 days
      // from today whatever the calendar day is (gate 2026-12-16,
      // Cairo day 16, exposed the stale expectation). The calendar
      // branch for an obligation older than the grace is covered by
      // subscription-math.spec.ts shouldSuspendVendorDaily cases.
      const expectSuspend = false;
      suspendedIds = report.suspended.map((s: ApiBody) => s.vendorId);
      expect(suspendedIds.includes(probeId)).toBe(expectSuspend);
      expect((await vendorState(adminFail, probeId, FAIL_BASE)).status).toBe(
        expectSuspend ? 'suspended' : 'approved',
      );
      // The 0-EGP vendor stays active whatever the day says.
      expect(suspendedIds.includes(zeroVendorId)).toBe(false);
      expect(
        (await vendorState(adminFail, zeroVendorId, FAIL_BASE)).status,
      ).toBe('approved');
    } finally {
      for (const id of suspendedIds) await reactivate(adminFail, id, FAIL_BASE);
      await setGraceDaysOk(adminFail, 7, FAIL_BASE);
    }
  });

  it('grace 0: a probe started TODAY does not suspend same-day (finance #26 grace from obligation start); 0-EGP never does', async () => {
    const probeId = await makeProbeVendor(
      adminFail,
      userIdOf((await freshCustomer(FAIL_BASE)).token),
      'صفر-مهلة',
      300,
      FAIL_BASE,
    );
    let suspendedIds: string[] = [];
    try {
      await setGraceDaysOk(adminFail, 0, FAIL_BASE);
      const report = await runDailyJob(adminFail, FAIL_BASE);
      const day = Number(String(report.date).slice(8));
      expect(day).toBeGreaterThanOrEqual(1);
      suspendedIds = report.suspended.map((s: ApiBody) => s.vendorId);
      expect(suspendedIds.includes(probeId)).toBe(false);
      expect((await vendorState(adminFail, probeId, FAIL_BASE)).status).toBe(
        'approved',
      );
      expect(suspendedIds.includes(zeroVendorId)).toBe(false);
      expect(
        (await vendorState(adminFail, zeroVendorId, FAIL_BASE)).status,
      ).toBe('approved');
    } finally {
      for (const id of suspendedIds) await reactivate(adminFail, id, FAIL_BASE);
      await setGraceDaysOk(adminFail, 7, FAIL_BASE);
    }
  });
});
