// R53 — courier live-GPS chain over real HTTP (same surface the app talks
// to). Covers: POST/GET /couriers/me/location round-trip, the documented
// empty state for a non-courier, 403 for a non-approved courier, and the
// available-couriers distance ordering with ?vendorId= (the seed fixture
// restaurant now carries real place coordinates). The deep suite is
// test-e2e.py; this spec is the fast public-surface smoke test.
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiNested {
  [key: string]: unknown;
  affiliationLabel?: string | null;
  coverageAreas?: string[];
  lastLocationAt?: string | null;
  lat?: number | string | null;
  lng?: number | string | null;
  vehicleType?: string | null;
}
interface ApiRow {
  [key: string]: unknown;
  courier?: ApiNested | null;
  distanceKm?: number | null;
  hasFreshLocation?: boolean;
  hasLocation?: boolean;
  id?: string;
  lastLocationAt?: string | null;
  lat?: number | string | null;
  lng?: number | string | null;
  nameAr?: string;
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['hasFreshLocation', 'hasLocation'],
  nullableNumber: ['distanceKm'],
  nullableNumeric: ['lat', 'lng'],
  nullableString: ['affiliationLabel', 'lastLocationAt', 'vehicleType'],
  record: ['courier'],
  string: ['code', 'id', 'nameAr', 'status', 'token'],
  strings: ['coverageAreas'],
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
          if (typeof value !== 'string') throw bad('string');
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

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body: parseApiBody(body) };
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
  return body.token as string;
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

async function loginSeed(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'R خمسة ثلاثة test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id as string, token: v.body.token as string };
}

async function restaurantId(): Promise<string> {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const rest = mustRow(
    rowsOf(vendors.body).find((v) => (v.nameAr ?? '').includes('الشيف')),
    'seeded restaurant vendor',
  );
  expect(rest).toBeTruthy();
  return rest.id as string;
}

describe('courier live GPS (R53)', () => {
  it('seed restaurant carries real place coordinates', async () => {
    const id = await restaurantId();
    const { status, body } = await get(`/vendors/${id}`);
    expect(status).toBe(200);
    expect(body.lat).not.toBeNull();
    expect(Math.abs(Number(body.lat) - 30.751545)).toBeLessThan(0.001);
    expect(Math.abs(Number(body.lng) - 31.457491)).toBeLessThan(0.001);
  }, 60000);

  it('seed courier posts a live location and reads it back', async () => {
    const courier = await loginSeed('01000000004');
    const { status, body } = await req(
      'POST',
      '/couriers/me/location',
      courier,
      { lat: 30.7515, lng: 31.4574, accuracy: 10 },
    );
    expect([200, 201]).toContain(status);
    expect(Number(body.lat)).toBe(30.7515);
    expect(body.lastLocationAt).toBeTruthy();
    const back = await req('GET', '/couriers/me/location', courier);
    expect(back.status).toBe(200);
    expect(back.body.hasLocation).toBe(true);
    expect(Number(back.body.lat)).toBe(30.7515);
    expect(Number(back.body.lng)).toBe(31.4574);
  }, 60000);

  it('GET /couriers/me carries the last known position as numbers (R56 NEW-2)', async () => {
    const courier = await loginSeed('01000000004');
    const posted = await req('POST', '/couriers/me/location', courier, {
      lat: 30.7515,
      lng: 31.4574,
      accuracy: 10,
    });
    expect([200, 201]).toContain(posted.status);
    const { status, body } = await req('GET', '/couriers/me', courier);
    expect(status).toBe(200);
    expect(typeof body.lat).toBe('number');
    expect(typeof body.lng).toBe('number');
    expect(body.lat).toBe(30.7515);
    expect(body.lng).toBe(31.4574);
    expect(body.lastLocationAt).toBeTruthy();
  }, 60000);

  it('session courier (/auth/me) carries position + profile fields (R56 NEW-2/NEW-4)', async () => {
    const courier = await loginSeed('01000000004');
    await req('POST', '/couriers/me/location', courier, {
      lat: 30.7515,
      lng: 31.4574,
      accuracy: 10,
    });
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone: '01000000004',
      password: seedPassword(),
    });
    expect([200, 201]).toContain(status);
    const c = body.courier;
    expect(c).toBeTruthy();
    expect(typeof c?.lat).toBe('number');
    expect(typeof c?.lng).toBe('number');
    expect(c?.lastLocationAt).toBeTruthy();
    expect(c?.vehicleType).toBe('motorcycle');
    expect(c?.coverageAreas).toEqual(['ديرب نجم', 'قرية بهنيا', 'عزبة النور']);
    expect(c?.affiliationLabel).toBe('حر');
  }, 60000);

  it('non-courier GET /couriers/me/location returns the documented empty state', async () => {
    const { token } = await freshCustomer();
    const { status, body } = await req('GET', '/couriers/me/location', token);
    expect(status).toBe(200);
    expect(body.hasLocation).toBe(false);
    expect(body.lat).toBeNull();
    expect(body.lng).toBeNull();
  }, 60000);

  it('non-approved courier POST /couriers/me/location -> 403', async () => {
    const admin = await ownerToken();
    const { token } = await freshCustomer();
    const { status, body } = await req('POST', '/couriers/register', token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending_approval');
    const denied = await req('POST', '/couriers/me/location', token, {
      lat: 30.75,
      lng: 31.45,
      accuracy: 10,
    });
    expect(denied.status).toBe(403);
    const del = await req('DELETE', `/couriers/${body.id}`, admin);
    expect(del.status).toBe(200);
  }, 60000);

  it('available-couriers orders by true distance with ?vendorId=', async () => {
    const admin = await ownerToken();
    const courier = await loginSeed('01000000004');
    const vendor = await loginSeed('01000000001');
    const rest = await restaurantId();
    // Near courier = seed courier, ~10 m from the restaurant.
    await req('POST', '/couriers/me/location', courier, {
      lat: 30.7515,
      lng: 31.4574,
      accuracy: 10,
    });
    // Far courier = fresh user, ~6 km away.
    const far = await freshCustomer();
    const reg = await req('POST', '/couriers/register', far.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(reg.status);
    const appr = await req('PATCH', `/couriers/${reg.body.id}/approve`, admin);
    expect(appr.status).toBe(200);
    await req('POST', '/couriers/me/location', far.token, {
      lat: 30.8,
      lng: 31.5,
      accuracy: 10,
    });
    const { status, body } = await req(
      'GET',
      `/deliveries/available-couriers?vendorId=${rest}`,
      vendor,
    );
    expect(status).toBe(200);
    const rows = rowsOf(body);
    // GEO-EXTRA P1-2: the vendor list is an allowlist — no raw
    // coordinates/license/note/phone. Find the near courier by its
    // distance instead of the old leaked lat field.
    const seedRow = mustRow(
      rows.find((c) => c.distanceKm != null && Number(c.distanceKm) < 0.5),
      'seed courier row',
    );
    expect(seedRow.lat).toBeUndefined();
    expect(seedRow.lng).toBeUndefined();
    expect(seedRow.licenseNo).toBeUndefined();
    expect(seedRow.note).toBeUndefined();
    expect(seedRow.phone).toBeUndefined();
    const farRow = mustRow(
      rows.find((c) => c.id === reg.body.id),
      'far courier row',
    );
    expect(seedRow).toBeTruthy();
    expect(farRow).toBeTruthy();
    expect(rows.indexOf(seedRow)).toBeLessThan(rows.indexOf(farRow));
    expect(seedRow.distanceKm).not.toBeNull();
    expect(seedRow.distanceKm).toBeLessThan(0.5);
    expect(farRow.distanceKm).toBeGreaterThan(1);
    expect(seedRow.hasFreshLocation).toBe(true);
    expect(farRow.hasFreshLocation).toBe(true);
    const del = await req('DELETE', `/couriers/${reg.body.id}`, admin);
    expect(del.status).toBe(200);
  }, 120000);
});
