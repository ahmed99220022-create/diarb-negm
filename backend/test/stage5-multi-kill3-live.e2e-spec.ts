// Stage5 multi-instance deepening (2026-12-22): THREE backend
// processes (API_BASE + API_BASE_B + API_BASE_C, distinct ports)
// sharing ONE isolated synthetic Postgres (DATABASE_URL must name
// a diarbnegm_ci* throwaway DB — asserted below, never production),
// each with a LIMITED pool (DB_POOL_MAX=4 set by the proof
// workflow, verified live via pg_stat_activity in T0), plus
// kill-mid-race: instance B is SIGKILLed while its transaction is
// provably in flight (blocked on a row lock the test holds, seen
// in pg_stat_activity under B's application_name), then restarted
// by the test; invariants must hold on A/C alone while B is down
// and after B returns (no half-written state, no duplication).
//  T0 three instances healthy/distinct/shared DB + pool counts.
//  T1 partial-offer accept vs picked_up, 6 rounds rotating pairs.
//  T2 package replay vs cancel-session, 6 rounds rotating pairs,
//     triple replay (A+B+C) after cancel refuses on all three.
//  T3 delivery-code guesses split across A/B/C: fresh+9, 3/5+6,
//     expired 4/5+6 — budget ends exactly 5/locked, never reset.
//  K1 kill B mid accept-vs-pickup, both directions (accept on B /
//     pickup on B), restart B, retry refuses/completes cleanly.
//  K2 kill B mid replay-vs-cancel: (a) cancel on B blocked in tx,
//     replay on A; (b) 40-replay burst on B + cancel on A, B killed
//     15ms in (in-flight resets counted). Restart, replay 409.
//  K3 kill B mid delivery-code guesses (A+B blocked on order lock):
//     B increments roll back, A increments land exactly; restart B
//     and finish the budget to exactly 5/locked, never overshoot.
import { spawn } from 'child_process';
import * as fs from 'fs';
type ApiRow = {
  [key: string]: unknown;
  body: ApiRow;
  code: string;
  id: string;
  items: ApiRow[];
  message: string;
  nameAr: string;
  offer: ApiRow;
  orderId: string;
  sessions: ApiRow[];
  slug: string;
  status: string;
  token: string;
  total: number;
};
const asRows = (v: unknown): ApiRow[] =>
  Array.isArray(v) ? (v as ApiRow[]) : [];
const must = <T>(v: T | undefined, label = 'row'): T => {
  if (v === undefined) throw new Error(`missing ${label}`);
  return v;
};
const A = process.env.API_BASE || '';
const B = process.env.API_BASE_B || '';
const C = process.env.API_BASE_C || '';
if (!A || !B || !C || A === B || B === C || A === C)
  throw new Error('API_BASE/API_BASE_B/API_BASE_C must be set and distinct');
const B_PID_FILE = process.env.B_PID_FILE || '';
if (!B_PID_FILE) throw new Error('B_PID_FILE env var is required');
jest.setTimeout(600000);

// pg ships no types in this repo; slice of its client API used here.
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: { connectionString?: string }) => PgClient;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: PgClientCtor };

function dbUrl(): string {
  const url = process.env.DATABASE_URL || '';
  // Synthetic-only guard: refuse anything but a CI throwaway DB.
  if (!/diarbnegm_ci/.test(url))
    throw new Error('DATABASE_URL must name a diarbnegm_ci* throwaway DB');
  return url;
}
async function db<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const c = new Client({ connectionString: dbUrl() });
  await c.connect();
  try {
    const r = await c.query<T>(sql, params);
    return r.rows;
  } finally {
    await c.end();
  }
}
// Hold a row lock so racing transactions on A/B provably block
// inside Postgres (visible as Lock waiters per application_name)
// before B is killed — deterministic mid-transaction kill, not a
// timing guess. Table is whitelisted; id is parameterised.
async function holdRowLock(table: string, id: string) {
  if (!['orders', 'bookings', 'deliveries'].includes(table))
    throw new Error(`holdRowLock table not allowed: ${table}`);
  const c = new Client({ connectionString: dbUrl() });
  await c.connect();
  await c.query('BEGIN');
  await c.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
  return {
    release: async () => {
      try {
        await c.query('COMMIT');
      } finally {
        await c.end();
      }
    },
  };
}
async function lockWaiters(appName: string): Promise<number> {
  const rows = await db<{ n: string }>(
    `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database()
        AND application_name = $1 AND wait_event_type = 'Lock'`,
    [appName],
  );
  return Number(rows[0].n);
}
async function waitForWaiter(appName: string, timeoutMs = 12000) {
  const t0 = Date.now();
  for (;;) {
    const n = await lockWaiters(appName);
    if (n >= 1) return n;
    if (Date.now() - t0 > timeoutMs)
      throw new Error(`no Lock waiter for ${appName} within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function req(
  base: string,
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(base + path, {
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
type RawResult = { ok: boolean; status: number; body: ApiRow };
async function reqRaw(
  base: string,
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
): Promise<RawResult> {
  try {
    const r = await req(base, method, path, token, payload);
    return { ok: true, ...r };
  } catch {
    return { ok: false, status: 0, body: {} as ApiRow };
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function killB(): Promise<number> {
  const pid = Number(fs.readFileSync(B_PID_FILE, 'utf8').trim());
  if (!pid) throw new Error('bad B pid file');
  process.kill(pid, 'SIGKILL');
  const t0 = Date.now();
  for (;;) {
    const h = await reqRaw(B, 'GET', '/health');
    if (!h.ok) break;
    if (Date.now() - t0 > 15000) throw new Error('B still healthy after kill');
    await sleep(100);
  }
  // A/C must stay healthy alone while B is down.
  for (const base of [A, C]) {
    const h = await req(base, 'GET', '/health');
    expect(h.status).toBe(200);
  }
  console.log(`killB pid=${pid} down, A/C healthy`);
  return pid;
}
async function restartB(): Promise<number> {
  const port = new URL(B).port;
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: port,
    SEED: 'false',
    SCHEDULER_ENABLED: 'false',
    DB_APPLICATION_NAME: 'diarb-negm-b',
    DB_NAME: new URL(dbUrl()).pathname.slice(1),
    DB_SYNCHRONIZE: 'false',
    LOCAL_DEV: 'true',
    NODE_ENV: 'test',
    TZ: 'Africa/Cairo',
    ALLOW_LOOPBACK_RECEIPT_PHOTOS: '1',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    SUPABASE_URL: `http://127.0.0.1:${process.env.FAKE_STORAGE_PORT || '3865'}`,
    PLATFORM_BACKUP_ENABLED: 'true',
    PLATFORM_BACKUP_NIGHTLY_DISABLED: 'true',
    NODE_OPTIONS: '--max-old-space-size=2048',
  };
  delete env.DATABASE_URL;
  delete env.E2E_DB_URL;
  delete env.A2_DB_URL;
  delete env.TRANSLATION_LIFECYCLE_TEST_DB_URL;
  delete env.TRANSLATION_R2_TEST_DB_URL;
  const fd = fs.openSync('/tmp/dn-b-restart.log', 'a');
  const child = spawn('node', ['dist/main.js'], {
    cwd: process.cwd(),
    env,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);
  const pid = must(child.pid, 'restarted B pid');
  fs.writeFileSync(B_PID_FILE, String(pid));
  const t0 = Date.now();
  for (;;) {
    const h = await reqRaw(B, 'GET', '/health');
    if (h.ok && h.status === 200) break;
    if (Date.now() - t0 > 120000) throw new Error('B restart health timeout');
    await sleep(500);
  }
  console.log(`restartB pid=${pid} healthy`);
  return pid;
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}
async function ownerToken(base: string): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req(base, 'POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function seedLogin(base: string, phone: string): Promise<string> {
  const { status, body } = await req(base, 'POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
let phoneSeq = 0;
async function freshUser(base: string) {
  // Limited pool (4/instance) + A's scheduler can shed load with
  // 503 at boot; a real client retries. Fresh phone per attempt
  // (a shed register may or may not have committed).
  for (let attempt = 0; attempt < 8; attempt++) {
    const phone =
      `011${String(Date.now()).slice(-6)}${String(phoneSeq++).padStart(2, '0')}`.slice(
        0,
        11,
      );
    const { status, body } = await req(
      base,
      'POST',
      '/auth/register',
      undefined,
      {
        phone,
        password: seedPassword(),
        fullName: 'اختبار سباق النسخ المتزامنة',
      },
    );
    if (status === 503) {
      console.log(`freshUser 503 shed, retry ${attempt + 1}`);
      await sleep(3000);
      continue;
    }
    if (status !== 201)
      throw new Error(`register ${status}: ${String(body.message ?? '')}`);
    const v = await req(base, 'POST', '/auth/verify-phone', undefined, {
      phone,
      code: body.code,
    });
    expect([200, 201]).toContain(v.status);
    return { id: body.id, token: v.body.token, phone };
  }
  throw new Error('register kept shedding 503 after 8 attempts');
}
async function freshCourier(base: string) {
  const user = await freshUser(base);
  const admin = await ownerToken(base);
  const { status, body } = await req(
    base,
    'POST',
    '/couriers/register',
    user.token,
    {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    },
  );
  expect([200, 201]).toContain(status);
  const ap = await req(
    base,
    'PATCH',
    `/couriers/${body.id}/approve`,
    admin,
    {},
  );
  expect([200, 201]).toContain(ap.status);
  const av = await req(base, 'PATCH', '/couriers/me/availability', user.token, {
    availability: 'available',
  });
  expect([200, 201]).toContain(av.status);
  return { ...user, courierId: body.id };
}
async function seededRestaurant(base: string) {
  const vendors = await req(base, 'GET', '/vendors');
  expect(vendors.status).toBe(200);
  const vendor = must(
    asRows(vendors.body).find((v) => v.nameAr.includes('الشيف')),
    'restaurant',
  );
  const prods = await req(base, 'GET', `/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const sorted = [...asRows(prods.body)].sort(
    (a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0),
  );
  expect(sorted.length).toBeGreaterThanOrEqual(2);
  const vTok = await seedLogin(base, '01000000001');
  for (const p of sorted.slice(0, 2)) {
    const restock = await req(base, 'PATCH', `/products/${p.id}`, vTok, {
      stock: 500,
    });
    expect([200, 201]).toContain(restock.status);
  }
  return { vendor, product: sorted[0], product2: sorted[1], vTok };
}
async function confirmedCodOrder(
  base: string,
  customerToken: string,
  vendorId: string,
  vTok: string,
  items: { productId: string; quantity: number }[],
) {
  const made = await req(base, 'POST', '/orders', customerToken, {
    vendorId,
    items,
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(made.status);
  const order = made.body;
  const acc = await req(base, 'PATCH', `/orders/${order.id}/status`, vTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(acc.status);
  const admin = await ownerToken(base);
  const pool = await req(base, 'GET', '/deliveries/pool', admin);
  expect(pool.status).toBe(200);
  const delivery = must(
    asRows(pool.body).find((d) => d.orderId === order.id),
    'delivery',
  );
  return { order, delivery };
}
function datePlus(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}
async function freshVendor(base: string, slug: string, label: string) {
  const admin = await ownerToken(base);
  const cats = await req(base, 'GET', '/categories');
  expect(cats.status).toBe(200);
  const cat = must(
    asRows(cats.body).find((c) => c.slug === slug),
    `category ${slug}`,
  );
  const owner = await freshUser(base);
  const pending = await req(base, 'POST', '/vendors', owner.token, {
    nameAr: `${label} ${Date.now()}-${phoneSeq}`,
    categoryId: cat.id,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(pending.status);
  const approved = await req(
    base,
    'POST',
    `/vendors/${pending.body.id}/approve`,
    admin,
    {
      ownerId: owner.id,
      amountMonthly: 0,
      commissionPercent: 0,
      categoryId: cat.id,
    },
  );
  expect([200, 201]).toContain(approved.status);
  const ownerTok = await seedLogin(base, owner.phone);
  const pd = await req(
    base,
    'PATCH',
    `/vendors/${pending.body.id}/payment-details`,
    ownerTok,
    {
      paymentDetails: {
        instapay: 'proof@instapay',
        instapayName: 'محمد أحمد علي حسن',
        wallets: { vodafone: '01001234567' },
        walletNames: { vodafone: 'محمد أحمد علي حسن' },
      },
    },
  );
  expect(pd.status).toBe(200);
  return { vendorId: pending.body.id, categoryId: cat.id, owner, ownerTok };
}
async function packageVendor(base: string, label: string) {
  const { vendorId, categoryId, ownerTok } = await freshVendor(
    base,
    'education',
    label,
  );
  const prod = await req(
    base,
    'POST',
    `/vendors/${vendorId}/products`,
    ownerTok,
    {
      description: 'حصة سباق نسخ',
      nameAr: `حصة نسخ ${Date.now()}-${phoneSeq}`,
      categoryId,
      price: 80,
      stock: 100,
      kind: 'service',
    },
  );
  expect([200, 201]).toContain(prod.status);
  return { vendorId, productId: prod.body.id };
}
function packagePayload(
  vendorId: string,
  productId: string,
  key: string,
  dayOffset: number,
) {
  return {
    vendorId,
    productId,
    date: datePlus(dayOffset),
    timeSlot: '14:00',
    paymentMethod: 'instapay',
    sessionsCount: 3,
    sessionIntervalDays: 7,
    idempotencyKey: key,
    notes: 'سباق إعادة إرسال باقة نسخ',
  };
}
async function bookingCount(vendorId: string, userId: string) {
  const rows = await db<{ n: string }>(
    'SELECT count(*)::text AS n FROM bookings WHERE "vendorId" = $1 AND "userId" = $2',
    [vendorId, userId],
  );
  return Number(rows[0].n);
}
async function bookingStatus(base: string, id: string, admin: string) {
  const got = await req(base, 'GET', `/bookings/${id}`, admin);
  expect(got.status).toBe(200);
  return got.body.status;
}

describe('stage5 kill3 — three instances, shared DB, limited pool', () => {
  it('T0: A/B/C healthy, distinct, one DB, pool <=4 each', async () => {
    const chefIds: string[] = [];
    for (const base of [A, B, C]) {
      const h = await req(base, 'GET', '/health');
      expect(h.status).toBe(200);
      const vs = await req(base, 'GET', '/vendors');
      expect(vs.status).toBe(200);
      chefIds.push(
        must(
          asRows(vs.body).find((v) => v.nameAr.includes('الشيف')),
          'chef',
        ).id,
      );
    }
    expect(new Set(chefIds).size).toBe(1);
    const user = await freshUser(A);
    const tokC = await seedLogin(C, user.phone);
    const mine = await req(B, 'GET', '/orders/mine', tokC);
    expect(mine.status).toBe(200);
    const rows = await db<{ application_name: string; n: string }>(
      `SELECT application_name, count(*)::text AS n FROM pg_stat_activity
        WHERE datname = current_database()
          AND application_name LIKE 'diarb-negm-%'
        GROUP BY application_name ORDER BY application_name`,
    );
    const counts = Object.fromEntries(
      rows.map((r) => [r.application_name, Number(r.n)]),
    );
    console.log('T0 pool counts:', JSON.stringify(counts));
    for (const app of ['diarb-negm-a', 'diarb-negm-b', 'diarb-negm-c']) {
      expect(counts[app]).toBeGreaterThanOrEqual(1);
      expect(counts[app]).toBeLessThanOrEqual(4);
    }
  });
});

describe('stage5 kill3 — accept vs picked_up on three instances', () => {
  it('T1: 6 rounds rotating pairs never accept after receipt', async () => {
    const { vendor, product, product2, vTok } = await seededRestaurant(A);
    const pairs: [string, string][] = [
      [A, B],
      [B, C],
      [C, A],
      [B, A],
      [C, B],
      [A, C],
    ];
    const outcomes: string[] = [];
    for (let i = 0; i < pairs.length; i++) {
      const [acceptBase, pickupBase] = pairs[i];
      const customer = await freshUser(acceptBase);
      const { order, delivery } = await confirmedCodOrder(
        pickupBase,
        customer.token,
        vendor.id,
        vTok,
        [
          { productId: product.id, quantity: 1 },
          { productId: product2.id, quantity: 1 },
        ],
      );
      const offer = await req(
        pickupBase,
        'POST',
        `/orders/${order.id}/partial-offer`,
        vTok,
        {
          items: [{ productId: product2.id, quantity: 1 }],
          note: 'الصنف ده خلص من المورد',
        },
      );
      expect([200, 201]).toContain(offer.status);
      const courier = await freshCourier(pickupBase);
      const acc = await req(
        pickupBase,
        'POST',
        `/deliveries/${delivery.id}/accept`,
        courier.token,
      );
      expect([200, 201]).toContain(acc.status);
      const respondP = req(
        acceptBase,
        'POST',
        `/partial-offers/${offer.body.id}/respond`,
        customer.token,
        { accept: true },
      );
      if (i >= 3) await sleep(30);
      const pickupP = req(
        pickupBase,
        'PATCH',
        `/deliveries/${delivery.id}/status`,
        courier.token,
        { status: 'picked_up' },
      );
      const [respond, pickup] = await Promise.all([respondP, pickupP]);
      expect(pickup.status).toBeLessThan(300);
      expect(respond.status).toBeLessThan(500);
      const seen = await req(
        pickupBase,
        'GET',
        `/orders/${order.id}/partial-offer`,
        customer.token,
      );
      const after = await req(
        acceptBase,
        'GET',
        `/orders/${order.id}`,
        customer.token,
      );
      expect(after.body.status).not.toBe('cancelled');
      if (respond.status < 300) {
        outcomes.push('accept-first');
        expect(seen.body.offer?.status).toBe('accepted');
        expect(asRows(after.body.items).length).toBe(1);
      } else {
        outcomes.push('pickup-first');
        expect(respond.status).toBe(400);
        expect(String(respond.body.message ?? '')).toContain(
          'بعد ما المندوب استلمه',
        );
        expect(seen.body.offer?.status).toBe('pending');
        expect(asRows(after.body.items).length).toBe(2);
      }
    }
    console.log('T1 outcomes:', outcomes.join(','));
  });
});

describe('stage5 kill3 — package replay vs cancel on three instances', () => {
  it('T2: 6 rounds rotating pairs, triple replay refuses after cancel', async () => {
    const { vendorId, productId } = await packageVendor(A, 'مركز سباق النسخ');
    const admin = await ownerToken(C);
    const pairs: [string, string][] = [
      [A, B],
      [B, C],
      [C, A],
      [B, A],
      [C, B],
      [A, C],
    ];
    for (let i = 0; i < pairs.length; i++) {
      const [replayBase, cancelBase] = pairs[i];
      const customer = await freshUser(replayBase);
      const payload = packagePayload(
        vendorId,
        productId,
        `stage5-kill3-t2-${Date.now()}-${i}`,
        14 + i,
      );
      const made = await req(
        replayBase,
        'POST',
        '/bookings/service',
        customer.token,
        payload,
      );
      expect([200, 201]).toContain(made.status);
      const sessions = asRows(made.body.sessions);
      expect(sessions.length).toBe(3);
      const [s1, s2, s3] = sessions;
      const [replay, cancel] = await Promise.all([
        req(replayBase, 'POST', '/bookings/service', customer.token, payload),
        req(
          cancelBase,
          'POST',
          `/bookings/${s2.id}/cancel`,
          customer.token,
          {},
        ),
      ]);
      expect(cancel.status).toBeLessThan(300);
      expect([200, 201, 409]).toContain(replay.status);
      for (const s of [s1, s3])
        expect(await bookingStatus(cancelBase, s.id, admin)).not.toBe(
          'cancelled',
        );
      expect(await bookingStatus(replayBase, s2.id, admin)).toBe('cancelled');
      expect(await bookingCount(vendorId, customer.id)).toBe(3);
      const triple = await Promise.all(
        [A, B, C].map((base) =>
          req(base, 'POST', '/bookings/service', customer.token, payload),
        ),
      );
      for (const r of triple) expect(r.status).toBe(409);
      for (const s of [s1, s3])
        expect(await bookingStatus(A, s.id, admin)).not.toBe('cancelled');
      expect(await bookingCount(vendorId, customer.id)).toBe(3);
    }
    console.log('T2 rounds=6 all invariants held');
  });
});

type CodeRow = {
  deliveryCode: string | null;
  deliveryCodeAttempts: number;
  deliveryCodeLockedAt: string | null;
  deliveryCodeExpiresAt: string | null;
};
async function codeState(deliveryId: string): Promise<CodeRow> {
  const rows = await db<CodeRow>(
    'SELECT "deliveryCode", "deliveryCodeAttempts", "deliveryCodeLockedAt", "deliveryCodeExpiresAt" FROM deliveries WHERE id = $1',
    [deliveryId],
  );
  return must(rows[0], 'delivery row');
}
async function handoverJob(base: string) {
  const { vendor, product, vTok } = await seededRestaurant(base);
  const customer = await freshUser(base);
  const { order, delivery } = await confirmedCodOrder(
    base,
    customer.token,
    vendor.id,
    vTok,
    [{ productId: product.id, quantity: 1 }],
  );
  const courier = await freshCourier(base);
  for (const step of ['accept', 'picked_up', 'on_way', 'delivered']) {
    const r =
      step === 'accept'
        ? await req(
            base,
            'POST',
            `/deliveries/${delivery.id}/accept`,
            courier.token,
          )
        : await req(
            base,
            'PATCH',
            `/deliveries/${delivery.id}/status`,
            courier.token,
            {
              status: step,
            },
          );
    expect([200, 201]).toContain(r.status);
  }
  return { customer, courier, order, delivery };
}
const WRONG = '000000'; // makeDeliveryCode never issues below 100000
function splitGuesses3(deliveryId: string, token: string, perInstance: number) {
  const calls: Promise<{ status: number; body: ApiRow }>[] = [];
  for (let i = 0; i < perInstance; i++)
    for (const base of [A, B, C])
      calls.push(
        req(base, 'POST', `/deliveries/${deliveryId}/confirm-code`, token, {
          code: WRONG,
        }),
      );
  return Promise.all(calls);
}

describe('stage5 kill3 — delivery code budget on three instances', () => {
  it('T3a: fresh counter + 9 guesses split 3+3+3 ends exactly 5 locked', async () => {
    const a = await handoverJob(A);
    expect((await codeState(a.delivery.id)).deliveryCodeAttempts).toBe(0);
    const results = await splitGuesses3(a.delivery.id, a.customer.token, 3);
    for (const r of results) expect([400, 403]).toContain(r.status);
    const st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5);
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();
  });

  it('T3b: counter 3 + 6 guesses split 2+2+2 ends exactly 5 locked', async () => {
    const a = await handoverJob(B);
    await db('UPDATE deliveries SET "deliveryCodeAttempts" = 3 WHERE id = $1', [
      a.delivery.id,
    ]);
    const results = await splitGuesses3(a.delivery.id, a.customer.token, 2);
    for (const r of results) expect([400, 403]).toContain(r.status);
    const st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5);
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();
  });

  it('T3c: expired code at 4/5 + 6 guesses split 2+2+2 never restores budget', async () => {
    const a = await handoverJob(C);
    await db(
      `UPDATE deliveries SET "deliveryCodeAttempts" = 4,
         "deliveryCodeExpiresAt" = now() - interval '1 hour' WHERE id = $1`,
      [a.delivery.id],
    );
    const results = await splitGuesses3(a.delivery.id, a.customer.token, 2);
    for (const r of results) expect(r.status).toBeLessThan(500);
    const st = await codeState(a.delivery.id);
    expect([4, 5]).toContain(st.deliveryCodeAttempts); // never 0-3
    if (st.deliveryCodeAttempts === 5) {
      expect(st.deliveryCodeLockedAt).toBeTruthy();
      expect(st.deliveryCode).toBeNull();
    } else {
      expect(st.deliveryCode).toBeTruthy();
    }
    console.log(`T3c final attempts=${st.deliveryCodeAttempts}`);
  });
});

async function partialRaceSetup() {
  const { vendor, product, product2, vTok } = await seededRestaurant(A);
  const customer = await freshUser(A);
  const { order, delivery } = await confirmedCodOrder(
    A,
    customer.token,
    vendor.id,
    vTok,
    [
      { productId: product.id, quantity: 1 },
      { productId: product2.id, quantity: 1 },
    ],
  );
  const offer = await req(
    A,
    'POST',
    `/orders/${order.id}/partial-offer`,
    vTok,
    {
      items: [{ productId: product2.id, quantity: 1 }],
      note: 'الصنف ده خلص من المورد',
    },
  );
  expect([200, 201]).toContain(offer.status);
  const courier = await freshCourier(A);
  const acc = await req(
    A,
    'POST',
    `/deliveries/${delivery.id}/accept`,
    courier.token,
  );
  expect([200, 201]).toContain(acc.status);
  const before = await req(A, 'GET', `/orders/${order.id}`, customer.token);
  expect(asRows(before.body.items).length).toBe(2);
  return {
    customer,
    courier,
    order,
    delivery,
    offerId: offer.body.id,
    totalBefore: Number(before.body.total),
  };
}
async function orderSnapshot(base: string, orderId: string, token: string) {
  const seen = await req(
    base,
    'GET',
    `/orders/${orderId}/partial-offer`,
    token,
  );
  const after = await req(base, 'GET', `/orders/${orderId}`, token);
  expect(after.status).toBe(200);
  return {
    offerStatus: seen.body.offer?.status,
    items: asRows(after.body.items).length,
    status: after.body.status,
    total: Number(after.body.total),
  };
}
async function deliveryStatus(deliveryId: string) {
  const rows = await db<{ status: string }>(
    'SELECT status FROM deliveries WHERE id = $1',
    [deliveryId],
  );
  return must(rows[0], 'delivery').status;
}

describe('stage5 kill3 — kill B mid accept-vs-pickup', () => {
  it('K1a: accept on B blocked in tx, pickup on A; kill B, pickup lands, no half-accept', async () => {
    const s = await partialRaceSetup();
    const lock = await holdRowLock('orders', s.order.id);
    const acceptP = reqRaw(
      B,
      'POST',
      `/partial-offers/${s.offerId}/respond`,
      s.customer.token,
      { accept: true },
    );
    const pickupP = reqRaw(
      A,
      'PATCH',
      `/deliveries/${s.delivery.id}/status`,
      s.courier.token,
      { status: 'picked_up' },
    );
    await waitForWaiter('diarb-negm-b');
    await waitForWaiter('diarb-negm-a');
    await killB();
    const accept = await acceptP;
    expect(accept.ok).toBe(false); // killed in flight, tx rolled back
    await lock.release();
    const pickup = await pickupP;
    expect(pickup.ok).toBe(true);
    expect(pickup.status).toBeLessThan(300);
    // Invariants on A alone while B is down: offer untouched.
    const snap = await orderSnapshot(A, s.order.id, s.customer.token);
    expect(snap.offerStatus).toBe('pending');
    expect(snap.items).toBe(2);
    expect(snap.status).not.toBe('cancelled');
    expect(snap.total).toBe(s.totalBefore);
    expect(await deliveryStatus(s.delivery.id)).toBe('picked_up');
    await restartB();
    // Retry on restarted B: refuses after receipt, nothing duplicated.
    const retry = await req(
      B,
      'POST',
      `/partial-offers/${s.offerId}/respond`,
      s.customer.token,
      { accept: true },
    );
    expect(retry.status).toBe(400);
    const snap2 = await orderSnapshot(B, s.order.id, s.customer.token);
    expect(snap2.offerStatus).toBe('pending');
    expect(snap2.items).toBe(2);
    expect(snap2.total).toBe(s.totalBefore);
    console.log('K1a kill-mid-accept invariants held');
  });

  it('K1b: pickup on B blocked in tx, accept on A; kill B, accept lands once, pickup after restart', async () => {
    const s = await partialRaceSetup();
    const lock = await holdRowLock('orders', s.order.id);
    const pickupP = reqRaw(
      B,
      'PATCH',
      `/deliveries/${s.delivery.id}/status`,
      s.courier.token,
      { status: 'picked_up' },
    );
    const acceptP = reqRaw(
      A,
      'POST',
      `/partial-offers/${s.offerId}/respond`,
      s.customer.token,
      { accept: true },
    );
    await waitForWaiter('diarb-negm-b');
    await waitForWaiter('diarb-negm-a');
    await killB();
    const pickup = await pickupP;
    expect(pickup.ok).toBe(false);
    await lock.release();
    const accept = await acceptP;
    expect(accept.ok).toBe(true);
    expect(accept.status).toBeLessThan(300);
    const snap = await orderSnapshot(A, s.order.id, s.customer.token);
    expect(snap.offerStatus).toBe('accepted');
    expect(snap.items).toBe(1);
    expect(snap.status).not.toBe('cancelled');
    expect(await deliveryStatus(s.delivery.id)).toBe('accepted');
    await restartB();
    const pickup2 = await req(
      B,
      'PATCH',
      `/deliveries/${s.delivery.id}/status`,
      s.courier.token,
      { status: 'picked_up' },
    );
    expect(pickup2.status).toBeLessThan(300);
    const again = await req(
      B,
      'POST',
      `/partial-offers/${s.offerId}/respond`,
      s.customer.token,
      { accept: true },
    );
    expect([400, 409]).toContain(again.status);
    const snap2 = await orderSnapshot(C, s.order.id, s.customer.token);
    expect(snap2.offerStatus).toBe('accepted');
    expect(snap2.items).toBe(1); // removed exactly once
    expect(await deliveryStatus(s.delivery.id)).toBe('picked_up');
    console.log('K1b kill-mid-pickup invariants held');
  });
});

describe('stage5 kill3 — kill B mid replay-vs-cancel', () => {
  it('K2a: cancel on B blocked in tx, replay on A; kill B, session stays live, cancel after restart', async () => {
    const { vendorId, productId } = await packageVendor(A, 'مركز قتل النسخ');
    const admin = await ownerToken(A);
    const customer = await freshUser(A);
    const payload = packagePayload(
      vendorId,
      productId,
      `stage5-kill3-k2a-${Date.now()}`,
      21,
    );
    const made = await req(
      A,
      'POST',
      '/bookings/service',
      customer.token,
      payload,
    );
    expect([200, 201]).toContain(made.status);
    const [s1, s2, s3] = asRows(made.body.sessions);
    const lock = await holdRowLock('bookings', s2.id);
    const cancelP = reqRaw(
      B,
      'POST',
      `/bookings/${s2.id}/cancel`,
      customer.token,
      {},
    );
    const replayP = reqRaw(
      A,
      'POST',
      '/bookings/service',
      customer.token,
      payload,
    );
    await waitForWaiter('diarb-negm-b');
    const replay = await replayP;
    expect(replay.ok).toBe(true);
    expect([200, 201, 409]).toContain(replay.status);
    await killB();
    const cancel = await cancelP;
    expect(cancel.ok).toBe(false); // killed in flight, tx rolled back
    await lock.release();
    // On A alone: nothing half-cancelled, no duplicates.
    for (const s of [s1, s2, s3])
      expect(await bookingStatus(A, s.id, admin)).not.toBe('cancelled');
    expect(await bookingCount(vendorId, customer.id)).toBe(3);
    await restartB();
    const cancel2 = await req(
      B,
      'POST',
      `/bookings/${s2.id}/cancel`,
      customer.token,
      {},
    );
    expect(cancel2.status).toBeLessThan(300);
    const replay2 = await req(
      B,
      'POST',
      '/bookings/service',
      customer.token,
      payload,
    );
    expect(replay2.status).toBe(409);
    const replay3 = await req(
      C,
      'POST',
      '/bookings/service',
      customer.token,
      payload,
    );
    expect(replay3.status).toBe(409);
    for (const s of [s1, s3])
      expect(await bookingStatus(A, s.id, admin)).not.toBe('cancelled');
    expect(await bookingStatus(A, s2.id, admin)).toBe('cancelled');
    expect(await bookingCount(vendorId, customer.id)).toBe(3);
    console.log('K2a kill-mid-cancel invariants held');
  });

  it('K2b: 40-replay burst on B + cancel on A, kill B 15ms in; live sessions survive', async () => {
    const { vendorId, productId } = await packageVendor(A, 'مركز انفجار النسخ');
    const admin = await ownerToken(A);
    const customer = await freshUser(A);
    const payload = packagePayload(
      vendorId,
      productId,
      `stage5-kill3-k2b-${Date.now()}`,
      22,
    );
    const made = await req(
      A,
      'POST',
      '/bookings/service',
      customer.token,
      payload,
    );
    expect([200, 201]).toContain(made.status);
    const [s1, s2, s3] = asRows(made.body.sessions);
    const replaysP = Promise.all(
      Array.from({ length: 40 }, () =>
        reqRaw(B, 'POST', '/bookings/service', customer.token, payload),
      ),
    );
    const cancelP = reqRaw(
      A,
      'POST',
      `/bookings/${s2.id}/cancel`,
      customer.token,
      {},
    );
    await sleep(15);
    await killB();
    const replays = await replaysP;
    const reset = replays.filter((r) => !r.ok).length;
    const done = replays.filter((r) => r.ok);
    for (const r of done) expect([200, 201, 409]).toContain(r.status);
    console.log(`K2b replays reset=${reset} completed=${done.length}`);
    expect(reset).toBeGreaterThanOrEqual(1); // kill hit in-flight work
    const cancel = await cancelP;
    expect(cancel.ok).toBe(true);
    expect(cancel.status).toBeLessThan(300);
    for (const s of [s1, s3])
      expect(await bookingStatus(A, s.id, admin)).not.toBe('cancelled');
    expect(await bookingStatus(C, s2.id, admin)).toBe('cancelled');
    expect(await bookingCount(vendorId, customer.id)).toBe(3);
    await restartB();
    const replay2 = await req(
      B,
      'POST',
      '/bookings/service',
      customer.token,
      payload,
    );
    expect(replay2.status).toBe(409);
    for (const s of [s1, s3])
      expect(await bookingStatus(B, s.id, admin)).not.toBe('cancelled');
    expect(await bookingCount(vendorId, customer.id)).toBe(3);
    console.log('K2b kill-mid-replay-burst invariants held');
  });
});

describe('stage5 kill3 — kill B mid delivery-code guesses', () => {
  it('K3a: guesses A3+B3 blocked, kill B; A lands exactly 3, restart B finishes to 5', async () => {
    const a = await handoverJob(A);
    expect((await codeState(a.delivery.id)).deliveryCodeAttempts).toBe(0);
    const lock = await holdRowLock('orders', a.order.id);
    const guess = (base: string) =>
      reqRaw(
        base,
        'POST',
        `/deliveries/${a.delivery.id}/confirm-code`,
        a.customer.token,
        {
          code: WRONG,
        },
      );
    const aP = Promise.all([guess(A), guess(A), guess(A)]);
    const bP = Promise.all([guess(B), guess(B), guess(B)]);
    await waitForWaiter('diarb-negm-a');
    await waitForWaiter('diarb-negm-b');
    await killB();
    const bRes = await bP;
    for (const r of bRes) expect(r.ok).toBe(false);
    await lock.release();
    const aRes = await aP;
    for (const r of aRes) {
      expect(r.ok).toBe(true);
      expect(r.status).toBe(400);
    }
    // B increments rolled back: exactly A's 3, code still active.
    let st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(3);
    expect(st.deliveryCode).toBeTruthy();
    expect(st.deliveryCodeLockedAt).toBeNull();
    await restartB();
    for (let i = 0; i < 2; i++) {
      const r = await req(
        B,
        'POST',
        `/deliveries/${a.delivery.id}/confirm-code`,
        a.customer.token,
        { code: WRONG },
      );
      expect([400, 403]).toContain(r.status);
    }
    st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5);
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();
    const extra = await req(
      C,
      'POST',
      `/deliveries/${a.delivery.id}/confirm-code`,
      a.customer.token,
      { code: WRONG },
    );
    expect(extra.status).toBe(403);
    expect((await codeState(a.delivery.id)).deliveryCodeAttempts).toBe(5);
    console.log('K3a kill-mid-guesses invariants held');
  });

  it('K3b: counter 3, guesses A2+B4 blocked, kill B; A locks at exactly 5, no overshoot', async () => {
    const a = await handoverJob(A);
    await db('UPDATE deliveries SET "deliveryCodeAttempts" = 3 WHERE id = $1', [
      a.delivery.id,
    ]);
    const lock = await holdRowLock('orders', a.order.id);
    const guess = (base: string) =>
      reqRaw(
        base,
        'POST',
        `/deliveries/${a.delivery.id}/confirm-code`,
        a.customer.token,
        {
          code: WRONG,
        },
      );
    const aP = Promise.all([guess(A), guess(A)]);
    const bP = Promise.all([guess(B), guess(B), guess(B), guess(B)]);
    await waitForWaiter('diarb-negm-a');
    await waitForWaiter('diarb-negm-b');
    await killB();
    const bRes = await bP;
    for (const r of bRes) expect(r.ok).toBe(false);
    await lock.release();
    const aRes = await aP;
    for (const r of aRes) {
      expect(r.ok).toBe(true);
      expect([400, 403]).toContain(r.status);
    }
    const st = await codeState(a.delivery.id);
    expect(st.deliveryCodeAttempts).toBe(5); // 3 + A's 2, B rolled back
    expect(st.deliveryCode).toBeNull();
    expect(st.deliveryCodeLockedAt).toBeTruthy();
    await restartB();
    const extra = await req(
      B,
      'POST',
      `/deliveries/${a.delivery.id}/confirm-code`,
      a.customer.token,
      { code: WRONG },
    );
    expect(extra.status).toBe(403);
    expect((await codeState(a.delivery.id)).deliveryCodeAttempts).toBe(5);
    console.log('K3b kill-mid-guesses-at-3 invariants held');
  });
});
