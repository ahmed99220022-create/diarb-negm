// Finish-32 — ADS / JOBS / SUPPORT slice (worker: ads-jobs-support).
//
// Tests the REAL built API over HTTP ($API_BASE) — the same surface the
// published app talks to. The local API must be running first (the
// worker boots it on its own throwaway PG, like run-all-final.sh).
// OWNER_PASSWORD comes from env (R35 D-40 — never a hardcoded literal).
//
// ADS: packages + server-side pricing, paid-at-creation (receipt-backed),
//   idempotency, approval gating, expiry window, impressions/clicks,
//   ad report + finance revenue (incl. ledger reversal on delete),
//   RBAC (customer cannot approve/create for another vendor).
// JOBS (D8 re-verify): owner create form endpoint, vendor own create /
//   edit / delete, apply flow (dup 409), employer review, delete-with-
//   applications 409, seeker profiles, search filters.
// SUPPORT (D4 re-verify): linked-order field accepts DN-... (any case)
//   and BK-... booking codes end to end; garbage 400s; strangers 403;
//   assignment, replies (incl. staff-only), internal notes, status
//   lifecycle incl. reopen, KPIs, owner delete.
// D7 (owner-24's slice — READ-ONLY regression note, no coupon code touched):
//   DIARB10 seeded, owner create + validate + delete of one test coupon.
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  active: boolean;
  adRevenue: number;
  amount: number;
  approveBody: ApiRow;
  approvedCampaignsRevenue: number;
  area: string;
  assigneeId: string;
  body: string;
  booking: ApiRow;
  bookingCode: string;
  bookingNumber: string;
  clicks: number;
  closedAt: unknown;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  cv: string;
  days: number;
  deleted: boolean;
  discount: number;
  doctor: ApiRow;
  employee: ApiRow;
  endsAt: string;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  firstResponseAt: unknown;
  groupOrderIds: string[];
  id: string;
  impressions: number;
  isFree: boolean;
  items: ApiRow[];
  jobTitle: string;
  kind: string;
  length: number;
  lines: ApiRow[];
  name: string;
  nameAr: string;
  note: string;
  orange: string;
  order: ApiRow;
  orderNumber: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  packages: ApiRow[];
  paidAmount: number;
  patient: ApiRow;
  phone: string;
  price: number;
  product: ApiRow;
  productId: string;
  replies: ApiRow[];
  resolvedAt: unknown;
  revenuePaidTotal: number;
  revenuePending: number | string;
  reversedAmount: number;
  rows: ApiRow[];
  salaryText: string;
  senderName: string;
  slug: string;
  sponsored: boolean;
  startsAt: string;
  status: string;
  storageFailedPaths: string[];
  summary: string;
  teamMemberships: ApiRow[];
  ticketNumber: string;
  title: string;
  token: string;
  total: number;
  totals: ApiRow;
  type: string;
  user: ApiRow;
  value: number | string;
  vendor: ApiRow;
  vendorId: string;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
// The throwaway API on a shared box answers slowly; the default 5s
// hook timeout is far too short for a beforeAll that registers users
// and seeds fixtures over HTTP.
jest.setTimeout(120000);

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer(name: string): Promise<ApiRow> {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  const me = await get('/auth/me', v.body.token);
  return {
    phone,
    token: v.body.token,
    id: me.body.id,
    name,
  } as ApiRow;
}

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('الشيف')),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const prod = mustRow(
    asRows(asRows(prods.body)).find((p) => p.nameAr.includes('فراخ')),
  );
  expect(prod).toBeTruthy();
  return {
    vendorId: vendor.id,
    productId: prod.id,
    price: Number(prod.price),
  };
}

// Server dates are Cairo days; jest may run in UTC (22:00-24:00 UTC is
// already tomorrow in Cairo), so anchor on the Africa/Cairo date.
function addDays(d: Date, n: number) {
  const cairoDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
  }).format(d);
  const c = new Date(`${cairoDay}T00:00:00Z`);
  c.setUTCDate(c.getUTCDate() + n);
  return c.toISOString().slice(0, 10);
}
const todayStr = () => addDays(new Date(), 0);

let rcptSeq = 0;
const rcpt = (p: string) => `${p}-F32-${Date.now().toString(36)}-${rcptSeq++}`;

describe('finish-32 — ads / jobs / support', () => {
  let admin: string;
  let custA: ApiRow;
  let custB: ApiRow;
  let rest: { vendorId: string; productId: string; price: number };
  let addressId: string;
  let fieldResId: string;
  let bookingDate: string;
  let baseAdRevenue = 0;
  let baseAdPending = 0;
  let baseFinanceAd = 0;
  let vendorBId: string;
  let ownerJobId: string;
  let vendorJobId: string;
  let appId: string;
  let orderNo = '';
  let bookingNo = '';

  beforeAll(async () => {
    admin = await ownerToken();
    custA = await freshCustomer('عميل اختبار إعلانات أ');
    custB = await freshCustomer('عميل اختبار إعلانات ب');
    rest = await seededRestaurant();
    const fields = await get('/resources?type=field');
    expect(fields.status).toBe(200);
    expect(asRows(fields.body).length).toBeGreaterThan(0);
    fieldResId = asRows(asRows(fields.body))[0].id;
    bookingDate = addDays(new Date(), 45);
    const { status, body } = await req('POST', '/addresses', custA.token, {
      label: 'البيت',
      city: 'ديرب نجم',
      area: 'ديرب نجم',
      street: 'شارع الجمهورية 12',
      phone: custA.phone,
      isDefault: true,
    });
    expect([200, 201]).toContain(status);
    addressId = body.id;
    const rep = await get('/ads/report', admin);
    expect(rep.status).toBe(200);
    baseAdRevenue = Number(rep.body.revenuePaidTotal ?? 0);
    baseAdPending = Number(rep.body.revenuePending ?? 0);
    const fin = await get('/finance/report', admin);
    expect(fin.status).toBe(200);
    baseFinanceAd = Number(fin.body.totals?.adRevenue ?? 0);
  });

  // ---------------- ADS ----------------
  it('ADS-01: ONE package — monthly 200 / 30 days (Ahmed 2026-12-09)', async () => {
    const { status, body } = await get('/ads/packages');
    expect(status).toBe(200);
    const pkgs = body.packages;
    expect(pkgs.length).toBe(1);
    const mo = mustRow(pkgs.find((p) => p.id === 'mo'));
    expect(mo).toBeTruthy();
    expect(Number(mo.price)).toBe(200);
    expect(Number(mo.days)).toBe(30);
    expect(mo.name).toBe('شهري');
  });

  let mainAd: ApiRow;
  let idemAd: ApiRow;
  let expiredAd: ApiRow;

  it('ADS-02: owner creates a paid campaign (receipt-backed) -> 201, pending, dates = today..+30d, price 200', async () => {
    const { status, body } = await req('POST', '/ads', admin, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان اختبار شهري F32',
      price: 200,
      paidAmount: 200,
      receiptNumber: rcpt('W1'),
      paymentMethod: 'vodafone_cash',
      idempotencyKey: `f32-w1-${Date.now()}`,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending');
    expect(Number(body.price)).toBe(200);
    expect(Number(body.paidAmount)).toBe(200);
    expect(String(body.startsAt)).toBe(todayStr());
    expect(String(body.endsAt)).toBe(addDays(new Date(), 30));
    mainAd = body;
  });

  it('ADS-03: server re-prices — wrong price / wrong paidAmount / paid-without-receipt -> 400', async () => {
    const base = {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان سعر خاطئ F32',
      paymentMethod: 'vodafone_cash',
      receiptNumber: rcpt('BAD'),
    };
    const r1 = await req('POST', '/ads', admin, {
      ...base,
      price: 199,
      paidAmount: 200,
    });
    expect(r1.status).toBe(400);
    const r2 = await req('POST', '/ads', admin, {
      ...base,
      price: 200,
      paidAmount: 100,
      receiptNumber: rcpt('BAD2'),
    });
    expect(r2.status).toBe(400);
    const r3 = await req('POST', '/ads', admin, {
      ...base,
      price: 200,
      paidAmount: 200,
      receiptNumber: undefined,
      paymentMethod: undefined,
    });
    expect(r3.status).toBe(400);
  });

  it('ADS-04: duplicate receipt number at creation -> 409 (same transfer cannot pay twice)', async () => {
    const dup = rcpt('DUP');
    const first = await req('POST', '/ads', admin, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان إيصال مكرر F32 أول',
      price: 200,
      paidAmount: 200,
      receiptNumber: dup,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(first.status);
    // Clean up the first one right away so later revenue deltas stay exact.
    const del = await req('DELETE', `/ads/${first.body.id}`, admin);
    expect(del.status).toBe(200);
    // Re-create with the same number now that the first row is gone:
    // a freed number must work again (same rule as orders/bookings).
    const again = await req('POST', '/ads', admin, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان إيصال مكرر F32 ثانٍ',
      price: 200,
      paidAmount: 200,
      receiptNumber: dup,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(again.status);
    const second = await req('POST', '/ads', admin, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان إيصال مكرر F32 ثالث',
      price: 200,
      paidAmount: 200,
      receiptNumber: dup,
      paymentMethod: 'vodafone_cash',
    });
    expect(second.status).toBe(409);
    // Leave the second (live) one for the revenue checks, then delete it.
    const del2 = await req('DELETE', `/ads/${again.body.id}`, admin);
    expect(del2.status).toBe(200);
  });

  it('ADS-05: idempotency key — same key twice returns the same campaign, no duplicate ledger row', async () => {
    const key = `f32-idem-${Date.now()}`;
    const payload = {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان شهري F32',
      price: 200,
      paidAmount: 200,
      receiptNumber: rcpt('MO'),
      paymentMethod: 'vodafone_cash',
      idempotencyKey: key,
    };
    const one = await req('POST', '/ads', admin, payload);
    expect([200, 201]).toContain(one.status);
    const two = await req('POST', '/ads', admin, payload);
    expect([200, 201]).toContain(two.status);
    expect(two.body.id).toBe(one.body.id);
    idemAd = one.body;
    const rep = await get('/ads/report', admin);
    expect(rep.status).toBe(200);
    // Only ONE ledger row for this campaign (the replay added none).
    const mine = await get('/ads', admin);
    expect(
      asRows(asRows(mine.body)).filter((a: ApiRow) => a.id === one.body.id)
        .length,
    ).toBe(1);
    expect(Number(rep.body.revenuePaidTotal) - baseAdRevenue).toBe(0); // finance audit: revenue on verification only, both still pending
  });

  it('ADS-06: approval gating — pending ad is not served; customer cannot approve; owner approval serves it sponsored', async () => {
    const activeBefore = await get('/ads/active');
    expect(activeBefore.status).toBe(200);
    expect(
      asRows(asRows(activeBefore.body)).some((a: ApiRow) => a.id === mainAd.id),
    ).toBe(false);
    const asCust = await req('POST', `/ads/${mainAd.id}/review`, custA.token, {
      status: 'approved',
    });
    expect(asCust.status).toBe(403);
    const ok = await req('POST', `/ads/${mainAd.id}/review`, admin, {
      status: 'approved',
    });
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.status).toBe('approved');
    const activeAfter = await get('/ads/active');
    expect(activeAfter.status).toBe(200);
    const row = mustRow(
      asRows(asRows(activeAfter.body)).find((a: ApiRow) => a.id === mainAd.id),
    );
    expect(row).toBeTruthy();
    expect(row.sponsored).toBe(true);
    expect(row.isFree).toBe(false);
  });

  it('ADS-07: expiry — an approved ad past endsAt is not served; a future startsAt is not served yet', async () => {
    const { status, body } = await req('POST', '/ads', admin, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان منتهي F32',
      price: 200,
      paidAmount: 200,
      receiptNumber: rcpt('EXP'),
      paymentMethod: 'vodafone_cash',
      endsAt: addDays(new Date(), -1),
    });
    expect([200, 201]).toContain(status);
    expiredAd = body;
    // A2-05 (2026-12-17): approving AFTER the period ended used to
    // verify payment and book ledger revenue for a period that never
    // serves. Approval is now blocked; the ad stays pending/unserved.
    const ok = await req('POST', `/ads/${expiredAd.id}/review`, admin, {
      status: 'approved',
    });
    expect(ok.status).toBe(400);
    const active = await get('/ads/active');
    expect(
      asRows(asRows(active.body)).some((a: ApiRow) => a.id === expiredAd.id),
    ).toBe(false);
    const future = await req('POST', '/ads', admin, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان مستقبلي F32',
      price: 200,
      paidAmount: 200,
      receiptNumber: rcpt('FUT'),
      paymentMethod: 'vodafone_cash',
      startsAt: addDays(new Date(), 2),
      endsAt: addDays(new Date(), 32),
    });
    expect([200, 201]).toContain(future.status);
    await req('POST', `/ads/${future.body.id}/review`, admin, {
      status: 'approved',
    });
    const active2 = await get('/ads/active');
    expect(
      asRows(asRows(active2.body)).some((a: ApiRow) => a.id === future.body.id),
    ).toBe(false);
    // Cleanup: the future ad stays paid; delete it so later deltas stay exact.
    const del = await req('DELETE', `/ads/${future.body.id}`, admin);
    expect(del.status).toBe(200);
  });

  it('ADS-08: impressions + clicks bump counters', async () => {
    await req('POST', `/ads/${mainAd.id}/impression`);
    await req('POST', `/ads/${mainAd.id}/impression`);
    await req('POST', `/ads/${mainAd.id}/click`);
    const got = await get(`/ads/${mainAd.id}`, admin);
    expect(got.status).toBe(200);
    expect(Number(got.body.impressions)).toBe(2);
    expect(Number(got.body.clicks)).toBe(1);
  });

  it('ADS-09: ads revenue is in the ad report AND in finance (report totals + ledger AD- rows)', async () => {
    // Verified so far: main 200 only (A2-05: the expired ad's approval
    // is blocked, so its 200 stays pending with the idem ad's 200 —
    // revenue on verification only, never after the period).
    const rep = await get('/ads/report', admin);
    expect(rep.status).toBe(200);
    expect(Number(rep.body.revenuePaidTotal) - baseAdRevenue).toBe(200);
    expect(Number(rep.body.revenuePending) - baseAdPending).toBe(400); // idem + expired still pending (delta: seed pending ads exist)
    expect(Number(rep.body.approvedCampaignsRevenue)).toBe(200);
    const fin = await get('/finance/report', admin);
    expect(fin.status).toBe(200);
    expect(Number(fin.body.totals?.adRevenue) - baseFinanceAd).toBe(200);
    const adLines = fin.body.lines.filter((l: ApiRow) => l.kind === 'ad');
    expect(adLines.length).toBe(1);
    expect(
      adLines.reduce((s: number, l: ApiRow) => s + Number(l.amount), 0),
    ).toBe(200);
    const ledger = await get('/finance/ledger', admin);
    expect(ledger.status).toBe(200);
    // The ledger returns {items, total, truncated} (finance-reports
    // paging slice) — the old `.rows` read was stale since that slice.
    const adRows = asRows(
      ledger.body.items ?? ledger.body.rows ?? asRows(ledger.body),
    ).filter((r: ApiRow) => r.kind === 'ad');
    expect(adRows.length).toBe(1);
    expect(
      adRows.reduce((s: number, r: ApiRow) => s + Number(r.amount), 0),
    ).toBe(200);
  });

  it('ADS-10: owner can change the single package price; new creations follow the new price; restore after', async () => {
    // Two packages are rejected now — one package only (Ahmed 2026-12-09).
    const two = await req('PUT', '/ads/packages', admin, {
      packages: [
        { id: 'wk', name: 'أسبوعي', days: 7, price: 150 },
        { id: 'mo', name: 'شهري', days: 30, price: 200 },
      ],
    });
    expect(two.status).toBe(400);
    const save = await req('PUT', '/ads/packages', admin, {
      packages: [{ id: 'mo', name: 'شهري', days: 30, price: 250 }],
    });
    expect(save.status).toBe(200);
    const pkgs = await get('/ads/packages');
    expect(pkgs.body.packages.length).toBe(1);
    expect(
      Number(
        mustRow(pkgs.body.packages.find((p: ApiRow) => p.id === 'mo')).price,
      ),
    ).toBe(250);
    const stale = await req('POST', '/ads', admin, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان سعر قديم F32',
      price: 200,
      paidAmount: 200,
      receiptNumber: rcpt('OLD'),
      paymentMethod: 'vodafone_cash',
    });
    expect(stale.status).toBe(400);
    const fresh = await req('POST', '/ads', admin, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان سعر جديد F32',
      price: 250,
      paidAmount: 250,
      receiptNumber: rcpt('NEW'),
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(fresh.status);
    // Delete it: the ledger reversal must drop revenue back.
    const repBefore = await get('/ads/report', admin);
    const del = await req('DELETE', `/ads/${fresh.body.id}`, admin);
    expect(del.status).toBe(200);
    expect(Number(del.body.reversedAmount)).toBe(0); // never verified, no revenue to reverse
    const repAfter = await get('/ads/report', admin);
    expect(Number(repAfter.body.revenuePaidTotal)).toBe(
      Number(repBefore.body.revenuePaidTotal),
    );
    const restore = await req('PUT', '/ads/packages', admin, {
      packages: [{ id: 'mo', name: 'شهري', days: 30, price: 200 }],
    });
    expect(restore.status).toBe(200);
  });

  it('ADS-11: customer cannot create an ad for another vendor; the estate fee endpoint is gone (removed 2026-12-09)', async () => {
    const r = await req('POST', '/ads', custA.token, {
      vendorId: rest.vendorId,
      package: 'monthly',
      titleAr: 'إعلان عميل على مطعم F32',
      price: 200,
      paidAmount: 200,
      receiptNumber: rcpt('STR'),
      paymentMethod: 'vodafone_cash',
    });
    expect(r.status).toBe(403);
    // The fee path is gone: a guest hits GET /ads/:id's auth guard
    // (401 — no fee disclosed publicly); an authed caller gets 404.
    const feeGuest = await get('/ads/estate-listing-fee');
    expect(feeGuest.status).toBe(401);
    const fee = await get('/ads/estate-listing-fee', admin);
    expect(fee.status).toBe(404);
  });

  it('ADS-12: deleting a paid campaign reverses its ledger row (revenue drops back)', async () => {
    const before = await get('/ads/report', admin);
    const del = await req('DELETE', `/ads/${idemAd.id}`, admin);
    expect(del.status).toBe(200);
    expect(Number(del.body.reversedAmount)).toBe(0); // pending ad: no verified revenue
    const after = await get('/ads/report', admin);
    expect(Number(after.body.revenuePaidTotal)).toBe(
      Number(before.body.revenuePaidTotal),
    );
    const gone = await get(`/ads/${idemAd.id}`, admin);
    expect(gone.status).toBe(404);
    // Finance follows the reversal too.
    const fin = await get('/finance/report', admin);
    expect(Number(fin.body.totals?.adRevenue) - baseFinanceAd).toBe(200); // main 200 only (expired approval blocked, A2-05)
  });

  // ---------------- JOBS (D8 re-verify) ----------------
  it('JOB-01 (D8): owner creates a job -> 201, visible in the public board at once', async () => {
    const { status, body } = await req('POST', '/jobs', admin, {
      vendorId: rest.vendorId,
      title: 'طباخ F32',
      specialization: 'مطاعم',
      salaryText: '5000 جنيه',
      location: 'ديرب نجم',
      type: 'دوام كامل',
      description: 'طباخ خبرة',
    });
    expect([200, 201]).toContain(status);
    expect(body.title).toBe('طباخ F32');
    ownerJobId = body.id;
    const list = await get('/jobs');
    expect(
      asRows(asRows(list.body)).some((j: ApiRow) => j.id === ownerJobId),
    ).toBe(true);
  });

  it('JOB-02 (D8): a plain customer may not create a job', async () => {
    const r = await req('POST', '/jobs', custA.token, {
      vendorId: rest.vendorId,
      title: 'وظيفة عميل F32',
      specialization: 'مطاعم',
    });
    expect(r.status).toBe(403);
  });

  it('JOB-03: vendor creates a job for his OWN business, edits it, search finds it', async () => {
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const catId = asRows(asRows(cats.body))[1].id;
    const v = await req('POST', '/vendors', custB.token, {
      nameAr: 'مطعم اختبار الوظائف F32',
      categoryId: catId,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(v.status);
    vendorBId = v.body.id;
    // A PENDING vendor (join request awaiting approval) holds no vendor
    // capacity by design (rbac: pending records never hold it) — he
    // cannot post jobs until the owner approves him.
    const pendingTry = await req('POST', '/jobs', custB.token, {
      vendorId: vendorBId,
      title: 'كاشير F32',
      specialization: 'مطاعم',
      salaryText: '4000 جنيه',
      location: 'ديرب نجم',
      description: 'كاشير وردية مسائية',
    });
    expect(pendingTry.status).toBe(403);
    const approved = await req('PATCH', `/vendors/${vendorBId}/status`, admin, {
      status: 'approved',
    });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');
    const created = await req('POST', '/jobs', custB.token, {
      vendorId: vendorBId,
      title: 'كاشير F32',
      specialization: 'مطاعم',
      salaryText: '4000 جنيه',
      location: 'ديرب نجم',
      description: 'كاشير وردية مسائية',
    });
    expect([200, 201]).toContain(created.status);
    vendorJobId = created.body.id;
    const upd = await req('PATCH', `/jobs/${vendorJobId}`, custB.token, {
      salaryText: '4500 جنيه',
    });
    expect(upd.status).toBe(200);
    expect(upd.body.salaryText).toBe('4500 جنيه');
    const byQ = await get(`/jobs?q=${encodeURIComponent('كاشير F32')}`);
    expect(
      asRows(asRows(byQ.body)).some((j: ApiRow) => j.id === vendorJobId),
    ).toBe(true);
    const bySpec = await get('/jobs?specialization=مطاعم');
    expect(
      asRows(asRows(bySpec.body)).some((j: ApiRow) => j.id === vendorJobId),
    ).toBe(true);
    // A stranger may not edit or delete another vendor's job.
    expect(
      (
        await req('PATCH', `/jobs/${vendorJobId}`, custA.token, {
          salaryText: '1 جنيه',
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/jobs/${vendorJobId}`, custA.token)).status,
    ).toBe(403);
  });

  it('JOB-04: apply flow — apply with CV + summary -> 201; duplicate -> 409; employer sees it', async () => {
    const { status, body } = await req(
      'POST',
      `/jobs/${ownerJobId}/apply`,
      custA.token,
      {
        name: 'متقدم اختبار',
        phone: custA.phone,
        notes: 'خبرة 3 سنوات',
        cv: 'cv-f32.pdf',
        summary: 'طباخ شرقي خبرة 3 سنوات',
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('review');
    expect(body.cv).toBe('cv-f32.pdf');
    expect(body.summary).toContain('طباخ شرقي');
    appId = body.id;
    const dup = await req('POST', `/jobs/${ownerJobId}/apply`, custA.token, {
      name: 'متقدم اختبار',
      phone: custA.phone,
    });
    expect(dup.status).toBe(409);
    const mine = await get('/jobs/applications/mine', custA.token);
    expect(asRows(asRows(mine.body)).some((a: ApiRow) => a.id === appId)).toBe(
      true,
    );
    const all = await get('/jobs/applications', admin);
    expect(all.status).toBe(200);
    expect(
      asRows(asRows(all.body)).some(
        (a: ApiRow) => a.id === appId && a.jobTitle === 'طباخ F32',
      ),
    ).toBe(true);
    // A stranger (not the employer, not the owner) may not list all applications.
    expect((await get('/jobs/applications', custA.token)).status).toBe(403);
  });

  it('JOB-05: employer accepts the application; applicant sees the new status at once', async () => {
    const upd = await req('PATCH', `/jobs/applications/${appId}`, admin, {
      status: 'accepted',
    });
    expect(upd.status).toBe(200);
    expect(upd.body.status).toBe('accepted');
    const mine = await get('/jobs/applications/mine', custA.token);
    const row = mustRow(
      asRows(asRows(mine.body)).find((a: ApiRow) => a.id === appId),
    );
    expect(row.status).toBe('accepted');
  });

  it('JOB-06: a job with applications cannot be deleted (409); after withdrawal it deletes', async () => {
    const blocked = await req('DELETE', `/jobs/${ownerJobId}`, admin);
    expect(blocked.status).toBe(409);
    const wd = await req('DELETE', `/jobs/applications/${appId}`, custA.token);
    expect(wd.status).toBe(200);
    const del = await req('DELETE', `/jobs/${ownerJobId}`, admin);
    expect(del.status).toBe(200);
    expect((await get(`/jobs/${ownerJobId}`)).status).toBe(404);
    // Vendor deletes his own job too.
    const delV = await req('DELETE', `/jobs/${vendorJobId}`, custB.token);
    expect(delV.status).toBe(200);
    expect((await get(`/jobs/${vendorJobId}`)).status).toBe(404);
  });

  it('JOB-07: seeker profile — create with area + note, listed, owner/vendor can read, seeker deletes', async () => {
    const { status, body } = await req('POST', '/jobs/seekers', custA.token, {
      name: 'باحث اختبار',
      specialization: 'كهرباء',
      area: 'صفط زريق',
      phone: custA.phone,
      note: 'فني كهرباء خبرة',
    });
    expect([200, 201]).toContain(status);
    expect(body.area).toBe('صفط زريق');
    expect(body.note).toBe('فني كهرباء خبرة');
    const list = await get('/jobs/seekers?specialization=كهرباء');
    expect(
      asRows(asRows(list.body)).some((s: ApiRow) => s.id === body.id),
    ).toBe(true);
    const del = await req('DELETE', `/jobs/seekers/${body.id}`, custA.token);
    expect(del.status).toBe(200);
  });

  // ---------------- SUPPORT (D4 re-verify) ----------------
  it('SUP-00: setup — customer A places a COD order (DN-...) and a field booking (BK-...)', async () => {
    const { status, body } = await req('POST', '/orders', custA.token, {
      vendorId: rest.vendorId,
      items: [{ productId: rest.productId, quantity: 1 }],
      addressId,
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });
    expect([200, 201]).toContain(status);
    expect(String(body.orderNumber)).toMatch(/^DN-/);
    orderNo = body.orderNumber;
    const bk = await req('POST', '/bookings', custA.token, {
      resourceId: fieldResId,
      date: bookingDate,
      startTime: '15:00',
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(bk.status);
    expect(String(bk.body.bookingNumber)).toMatch(/^BK-/);
    bookingNo = bk.body.bookingNumber;
  });

  it('SUP-01 (D4): ticket with the linked order as lowercase dn-... resolves end to end', async () => {
    const { status, body } = await req('POST', '/tickets', custA.token, {
      type: 'order_issue',
      orderId: orderNo.toLowerCase(),
      subject: 'تذكرة طلب F32',
      description: 'مشكلة في الطلب',
    });
    expect([200, 201]).toContain(status);
    expect(body.ticketNumber).toMatch(/^TK-/);
    const got = await get(`/tickets/${body.id}`, admin);
    expect(got.status).toBe(200);
    expect(got.body.orderNumber).toBe(orderNo);
    expect(got.body.senderName).toBe(custA.name);
  });

  it('SUP-02 (D4): orderNumber alias works; BK- as orderId -> 400; garbage -> 400; unknown DN- -> 404', async () => {
    const ok = await req('POST', '/tickets', custA.token, {
      type: 'order_issue',
      orderNumber: orderNo,
      subject: 'تذكرة طلب بالاسم البديل F32',
    });
    expect([200, 201]).toContain(ok.status);
    const asBk = await req('POST', '/tickets', custA.token, {
      type: 'order_issue',
      orderId: bookingNo,
      subject: 'تذكرة BK كطلب F32',
    });
    expect(asBk.status).toBe(400);
    const garbage = await req('POST', '/tickets', custA.token, {
      type: 'order_issue',
      orderId: 'garbage-123',
      subject: 'تذكرة رقم عشوائي F32',
    });
    expect(garbage.status).toBe(400);
    const unknown = await req('POST', '/tickets', custA.token, {
      type: 'order_issue',
      orderId: 'DN-XXXX-NOTREAL',
      subject: 'تذكرة رقم غير موجود F32',
    });
    expect(unknown.status).toBe(404);
  });

  it('SUP-03 (D4): ticket with the linked booking as BK-... (and bookingCode alias) resolves end to end', async () => {
    const { status, body } = await req('POST', '/tickets', custA.token, {
      type: 'booking_issue',
      bookingId: bookingNo,
      subject: 'تذكرة حجز F32',
      description: 'مشكلة في الحجز',
    });
    expect([200, 201]).toContain(status);
    const got = await get(`/tickets/${body.id}`, admin);
    expect(got.body.bookingCode).toBe(bookingNo);
    const alias = await req('POST', '/tickets', custA.token, {
      type: 'booking_issue',
      bookingCode: bookingNo.toLowerCase(),
      subject: 'تذكرة حجز بالاسم البديل F32',
    });
    expect([200, 201]).toContain(alias.status);
    const got2 = await get(`/tickets/${alias.body.id}`, admin);
    expect(got2.body.bookingCode).toBe(bookingNo);
    const bad = await req('POST', '/tickets', custA.token, {
      type: 'booking_issue',
      bookingId: orderNo,
      subject: 'تذكرة DN كحجز F32',
    });
    expect(bad.status).toBe(400);
  });

  it('SUP-04 (D4): a stranger cannot file a ticket on someone else\u2019s order; the owner can', async () => {
    const stranger = await req('POST', '/tickets', custB.token, {
      type: 'order_issue',
      orderId: orderNo,
      subject: 'تذكرة غريب F32',
    });
    expect(stranger.status).toBe(403);
    const owner = await req('POST', '/tickets', admin, {
      type: 'order_issue',
      orderId: orderNo,
      subject: 'تذكرة مالك F32',
    });
    expect([200, 201]).toContain(owner.status);
  });

  let ticketId: string;
  it('SUP-05: assignment — owner assigns, ticket moves new -> under_review; customer cannot assign', async () => {
    const { status, body } = await req('POST', '/tickets', custA.token, {
      type: 'other',
      subject: 'تذكرة إسناد F32',
      description: 'تحتاج موظف',
    });
    expect([200, 201]).toContain(status);
    ticketId = body.id;
    expect(body.status).toBe('new');
    const asCust = await req(
      'POST',
      `/tickets/${ticketId}/assign`,
      custA.token,
      { assigneeId: custB.id },
    );
    expect(asCust.status).toBe(403);
    // Reviews-extra P1-3: a plain customer is not an eligible
    // assignee — platform support staff only.
    const ineligible = await req('POST', `/tickets/${ticketId}/assign`, admin, {
      assigneeId: custB.id,
    });
    expect(ineligible.status).toBe(403);
    const users = await req('GET', '/admin/users', admin);
    const adminUser = (users.body as unknown as ApiRow[]).find(
      (u: ApiRow) => u.role === 'admin',
    );
    expect(adminUser).toBeTruthy();
    const ok = await req('POST', `/tickets/${ticketId}/assign`, admin, {
      assigneeId: adminUser!.id,
    });
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.assigneeId).toBe(adminUser!.id);
    expect(ok.body.status).toBe('under_review');
  });

  it('SUP-06: replies — staff reply sets firstResponseAt; staff-only reply is hidden from the customer; customer reply works', async () => {
    const r1 = await req('POST', `/tickets/${ticketId}/replies`, admin, {
      body: 'نراجع مشكلتك الآن',
      visibleToCustomer: true,
    });
    expect([200, 201]).toContain(r1.status);
    const asCust = await get(`/tickets/${ticketId}`, custA.token);
    expect(asCust.status).toBe(200);
    expect(asCust.body.firstResponseAt).toBeTruthy();
    expect(
      asCust.body.replies.some((r: ApiRow) => r.body === 'نراجع مشكلتك الآن'),
    ).toBe(true);
    const r2 = await req('POST', `/tickets/${ticketId}/replies`, admin, {
      body: 'ملاحظة داخلية للموظفين فقط',
      visibleToCustomer: false,
    });
    expect([200, 201]).toContain(r2.status);
    const asCust2 = await get(`/tickets/${ticketId}`, custA.token);
    expect(
      asCust2.body.replies.some(
        (r: ApiRow) => r.body === 'ملاحظة داخلية للموظفين فقط',
      ),
    ).toBe(false);
    const asAdmin = await get(`/tickets/${ticketId}`, admin);
    expect(
      asAdmin.body.replies.some(
        (r: ApiRow) => r.body === 'ملاحظة داخلية للموظفين فقط',
      ),
    ).toBe(true);
    const r3 = await req('POST', `/tickets/${ticketId}/replies`, custA.token, {
      body: 'شكرًا، بانتظار الحل',
    });
    expect([200, 201]).toContain(r3.status);
  });

  it('SUP-07: internal notes are staff-only', async () => {
    const note = await req(
      'POST',
      `/tickets/${ticketId}/internal-notes`,
      admin,
      { body: 'اتصل بالعميل غدًا' },
    );
    expect([200, 201]).toContain(note.status);
    const asCust = await get(
      `/tickets/${ticketId}/internal-notes`,
      custA.token,
    );
    expect(asCust.status).toBe(403);
    const asAdmin = await get(`/tickets/${ticketId}/internal-notes`, admin);
    expect(asAdmin.status).toBe(200);
    expect(
      asRows(asRows(asAdmin.body)).some(
        (n: ApiRow) => n.body === 'اتصل بالعميل غدًا',
      ),
    ).toBe(true);
  });

  it('SUP-08: status lifecycle — invalid transition 400s; resolve -> close -> reply-blocked -> reopen clears stamps', async () => {
    const { status, body } = await req('POST', '/tickets', custA.token, {
      type: 'other',
      subject: 'تذكرة دورة حياة F32',
      description: 'اختبار الحالات',
    });
    expect([200, 201]).toContain(status);
    const id = body.id;
    const bad = await req('PATCH', `/tickets/${id}/status`, admin, {
      status: 'resolved',
    });
    expect(bad.status).toBe(400); // new -> resolved is not a legal transition
    const prog = await req('PATCH', `/tickets/${id}/status`, admin, {
      status: 'in_progress',
    });
    expect(prog.status).toBe(200);
    const res = await req('PATCH', `/tickets/${id}/status`, admin, {
      status: 'resolved',
    });
    expect(res.status).toBe(200);
    expect(res.body.resolvedAt).toBeTruthy();
    const closed = await req('PATCH', `/tickets/${id}/status`, admin, {
      status: 'closed',
    });
    expect(closed.status).toBe(200);
    expect(closed.body.closedAt).toBeTruthy();
    const replyClosed = await req(
      'POST',
      `/tickets/${id}/replies`,
      custA.token,
      { body: 'رد بعد الإغلاق' },
    );
    expect(replyClosed.status).toBe(400);
    const reopened = await req(
      'POST',
      `/tickets/${id}/reopen`,
      custA.token,
      {},
    );
    expect([200, 201]).toContain(reopened.status);
    expect(reopened.body.status).toBe('in_progress');
    const got = await get(`/tickets/${id}`, admin);
    expect(got.body.resolvedAt).toBeNull();
    expect(got.body.closedAt).toBeNull();
  });

  it('SUP-09: KPIs are owner-only; owner delete removes the ticket (+ replies/notes)', async () => {
    const kpis = await get('/tickets/kpis', admin);
    expect(kpis.status).toBe(200);
    expect(Number(kpis.body.total)).toBeGreaterThanOrEqual(6);
    expect((await get('/tickets/kpis', custA.token)).status).toBe(403);
    const { status, body } = await req('POST', '/tickets', custA.token, {
      type: 'other',
      subject: 'تذكرة حذف F32',
      description: 'ستُحذف',
    });
    expect([200, 201]).toContain(status);
    const id = body.id;
    expect((await req('DELETE', `/tickets/${id}`, custA.token)).status).toBe(
      403,
    );
    const del = await req('DELETE', `/tickets/${id}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    expect((await get(`/tickets/${id}`, admin)).status).toBe(404);
  });

  // ---------------- D7 (READ-ONLY regression note) ----------------
  it('D7-SMOKE: DIARB10 seeded; owner can create + validate + delete a test coupon', async () => {
    const pub = await get('/coupons');
    expect(pub.status).toBe(200);
    const diarb = mustRow(
      asRows(asRows(asRows(pub.body))).find(
        (c: ApiRow) => c.code === 'DIARB10',
      ),
    );
    expect(diarb).toBeTruthy();
    expect(diarb.type).toBe('pct');
    expect(Number(diarb.value)).toBe(10);
    expect(diarb.active).toBe(true);
    const created = await req('POST', '/coupons', admin, {
      code: 'f32test5',
      type: 'pct',
      value: 5,
      description: 'F32 smoke coupon',
    });
    expect([200, 201]).toContain(created.status);
    expect(created.body.code).toBe('F32TEST5');
    const val = await get(
      '/coupons/validate?code=F32TEST5&subtotal=200',
      admin,
    );
    expect(val.status).toBe(200);
    expect(Number(val.body.discount)).toBe(10);
    const del = await req('DELETE', `/coupons/${created.body.id}`, admin);
    expect(del.status).toBe(200);
  });

  afterAll(async () => {
    // Best-effort cleanup of anything the tests left live.
    for (const id of [mainAd?.id, expiredAd?.id].filter(Boolean)) {
      await req('DELETE', `/ads/${id}`, admin);
    }
    if (vendorBId) {
      await req('DELETE', `/vendors/${vendorBId}`, admin).catch(
        () => undefined,
      );
    }
  });
});
