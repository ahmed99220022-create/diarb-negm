// Sections audit (candidate 63a3840) — real HTTP against $API_BASE
// with a seeded DB (SEED=true), like outings-games.e2e-spec.ts.
// Covers the fixed defects end-to-end:
//  S1 offline booking replay: same idempotencyKey returns the SAME
//     booking (no duplicate, no self-clash 409), different content
//     with the same key is a 409
//  S2 reports windows count outings bookings in their own bucket
//  S3 settlement create + mark-paid notify the vendor owner
//  S4 badge violation notifies the vendor owner
// Settlement (calc v2, b1e3399f): pays out ONLY platform-collected
// money (settled card), never vendor-collected instapay — creating
// one with no platform-held money is an honest 400 (net 0), pinned
// in S3. The card gateway is OFF, so the settled card session for
// the completed paid booking is seeded directly in the TEST db
// (synthetic stand-in for the gateway webhook; gateway stays OFF,
// no provider/card data). The booking itself is created/paid/
// completed via real APIs (its date is backdated synthetic in
// the test db so completion is legal — see backdateBookingDate).
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiNested {
  [key: string]: unknown;
  all?: ApiNested | null;
  bookings?: number;
  fields?: number;
  halls?: number;
  lessons?: number;
  med?: number;
  outings?: number;
  rental?: number;
  sections?: Record<string, number>;
  svc?: number;
  tables?: number;
}
interface ApiRow {
  [key: string]: unknown;
  id?: string;
  idempotentReplay?: boolean;
  items?: ApiRow[];
  message?: string;
  nameAr?: string;
  net?: number | string;
  notifications?: ApiRow[];
  status?: string;
  title?: string | null;
  titleAr?: string | null;
  totalPrice?: number | string;
  vendorId?: string | null;
  windows?: ApiNested | null;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['idempotentReplay'],
  nullableString: ['title', 'titleAr'],
  number: [
    'bookings',
    'fields',
    'halls',
    'lessons',
    'med',
    'outings',
    'rental',
    'svc',
    'tables',
  ],
  message: ['message'],
  numeric: ['totalPrice', 'net'],
  record: ['all', 'windows'],
  rows: ['items', 'notifications'],
  sections: ['sections'],
  string: ['id', 'nameAr', 'status', 'token', 'vendorId'],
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

function mustRow(row: ApiRow | undefined, label: string): ApiRow {
  if (!row) throw new Error(`expected API row not found: ${label}`);
  return row;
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
  const rows = rowsOf(r.body).length
    ? rowsOf(r.body)
    : (r.body.items ?? r.body.notifications ?? []);
  return rows.map((n) => String(n.titleAr ?? n.title ?? ''));
}
function futureDate(days: number): string {
  const d = new Date(Date.now() + days * 86400000);
  return d.toISOString().slice(0, 10);
}

// pg ships no types in this repo; this is the slice of its client
// API the spec actually uses (same shape as the budget siblings).
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
}) => PgClient;

// Seed ONE settled card checkout session in the TEST db only,
// simulating the gateway webhook having settled this booking's
// money to the platform (settlementStatus='settled' is the ground
// truth computeSettlement reads for platform-held money). Gateway
// stays OFF: no checkout, no provider call, no card data. The
// source booking row must exist in the target DB — seeding into
// the wrong database fails loudly instead of settling nothing.
async function seedSettledCardSession(
  bookingId: string,
  customerId: string,
  amountEgp: number,
  tag: string,
) {
  const { Client } = (await import('pg')) as unknown as {
    Client: PgClientCtor;
  };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5517'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm_sections',
  });
  await client.connect();
  try {
    const src = await client.query('SELECT id FROM bookings WHERE id = $1', [
      bookingId,
    ]);
    expect(src.rowCount).toBe(1);
    const stamp = `${tag}-${Date.now()}`;
    const r = await client.query(
      `INSERT INTO card_gateway_checkout_sessions
         ("userId", purpose, "referenceId", "amountMinor", currency,
          status, provider, "providerSessionId", "idempotencyKey",
          "requestHash", metadata, "paidAt", "settlementStatus",
          "settledAt")
       VALUES ($1, 'booking', $2, $3, 'EGP', 'paid', 'synthetic-e2e',
               $4, $5, $6, '{}'::jsonb, NOW(), 'settled', NOW())`,
      [
        customerId,
        bookingId,
        Math.round(amountEgp * 100),
        `synthetic-session-${stamp}`,
        `synthetic-idem-${stamp}`,
        'a'.repeat(64),
      ],
    );
    expect(r.rowCount).toBe(1);
  } finally {
    await client.end();
  }
}

// Completion is only legal once the appointment has started
// (adv-extra P0-3: completing a future booking freed its slot for
// resale), and this suite cannot wait out the booking date — so
// backdate the booking's date in the TEST db only (synthetic time
// travel, same precedent as r3fix's backdated order), then
// complete it through the real API.
async function backdateBookingDate(bookingId: string) {
  const { Client } = (await import('pg')) as unknown as {
    Client: PgClientCtor;
  };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5517'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm_sections',
  });
  await client.connect();
  try {
    const r = await client.query(
      'UPDATE bookings SET date = CURRENT_DATE - 1 WHERE id = $1',
      [bookingId],
    );
    expect(r.rowCount).toBe(1);
  } finally {
    await client.end();
  }
}

describe('sections audit fixes', () => {
  let customer: string;
  let owner: string;
  let outingsOwner: string;
  let resource: ApiRow;

  beforeAll(async () => {
    customer = await loginAs('01000000003');
    owner = await ownerToken();
    outingsOwner = await loginAs('01000000011');
    const r = await req('GET', '/resources?type=outings', customer);
    expect(r.status).toBe(200);
    resource = mustRow(
      rowsOf(r.body).find(
        (x) => x.nameAr === 'صالة ألعاب — ملاهي النجوم للأطفال',
      ),
      'seeded outings resource',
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
    const sec0 = before.body.windows?.all?.sections ?? {};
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
    expect(sum).toBe(before.body.windows?.all?.bookings);
  });

  it('S3: settlement create + mark-paid notify the vendor owner', async () => {
    // A real paid booking for this vendor via APIs, completed by
    // the vendor owner (earned gate: bookings settle only once
    // completed), then create with no amounts at all — the net is
    // server-recomputed (RC-F1).
    const bk = await req('POST', '/bookings', customer, {
      resourceId: resource.id,
      date: futureDate(23),
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    const amount = Number(bk.body.totalPrice);
    expect(amount).toBeGreaterThan(0);
    const rc = await req('POST', `/bookings/${bk.body.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: `S3-STL-${Date.now()}`,
      amount,
    });
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/bookings/${bk.body.id}/confirm-payment`,
      outingsOwner,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    // Appointment must have started before completion (P0-3) —
    // backdate synthetic in the test db, complete via real API.
    await backdateBookingDate(String(bk.body.id));
    const done = await req(
      'POST',
      `/bookings/${bk.body.id}/complete`,
      outingsOwner,
      {},
    );
    expect([200, 201]).toContain(done.status);
    expect(done.body.status).toBe('completed');
    // Cairo current month (the old 2099 label was a future-period
    // date bomb; the period is a label only — no date cutoff).
    const period = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
    }).format(new Date());
    // Calc v2 direction pin: the instapay money is vendor-collected
    // — the platform holds nothing, so create is an honest 400
    // with net 0, never a second payout of the vendor's own money.
    const refused = await req('POST', '/settlements', owner, {
      vendorId: resource.vendorId,
      period,
    });
    expect(refused.status).toBe(400);
    expect(String(refused.body.message)).toContain('محصّل لدى المنصة');
    expect(String(refused.body.message)).toContain('الصافي المحسوب 0');
    // ONE settled card session seeded synthetic in the test db
    // (gateway OFF — see seedSettledCardSession) makes the booking
    // amount platform-held; create then succeeds over real HTTP
    // with the net pinned to exactly that amount.
    const me = await req('GET', '/auth/me', customer);
    expect(me.status).toBe(200);
    expect(me.body.id).toBeTruthy();
    await seedSettledCardSession(
      String(bk.body.id),
      String(me.body.id),
      amount,
      'S3',
    );
    const created = await req('POST', '/settlements', owner, {
      vendorId: resource.vendorId,
      period,
    });
    expect([200, 201]).toContain(created.status);
    expect(Number(created.body.net)).toBe(amount);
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
