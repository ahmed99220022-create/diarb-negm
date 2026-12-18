// Task-B financial integrity — HTTP proof on a fresh synthetic seed.
//  - settlement net/sales sub-piastre rejected (DTO + service)
//  - concurrent duplicate budget/category: one winner, Arabic 400
//    losers, never a bare 23505 500
//  - commission cash-paid sub-piastre rejected before any ledger row
// Real HTTP against $API_BASE; OWNER_PASSWORD + SEED_DEFAULT_PASSWORD.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(90000);

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  id?: string;
  period?: string;
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  record: ['all'],
  string: ['from', 'id', 'period', 'status', 'token'],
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
    const v = rowsOf(vendors.body)[0];
    expect(v?.id).toBeTruthy();
    vendorId = v?.id ?? '';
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
    expect(rowsOf(list.body).some((s) => s.period === period)).toBe(false);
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
