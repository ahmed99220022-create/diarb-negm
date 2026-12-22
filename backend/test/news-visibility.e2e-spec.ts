// Audit-exec — GAP-1: GET /news is gated server-side on news_visible.
// The news section is hidden by default (spec: owner-only toggle); the
// public list used to return every row even while hidden, so a guest
// could read hidden-section content straight from the API (final-audit
// plan 3.20 / 4.16 expect GET /news -> [] while hidden). Managers keep
// the full list through GET /news/admin (categories.manage).
//
// Tests the REAL built API over HTTP (http://localhost:3000 by default,
// or $API_BASE) — the same surface the published app talks to. The local
// API must be running first. OWNER_PASSWORD comes from env (R35 D-40 —
// never a hardcoded literal).
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  id?: string;
  key?: string;
  status?: string;
  value?: unknown;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['visible'],
  string: ['code', 'id', 'key', 'status', 'token'],
  unknown: ['value'],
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

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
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

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'أخبار اختبار عام موحد', // four-part name required (R35 D-69)
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { phone, token: v.body.token as string };
}

describe('audit-exec GAP-1 — GET /news gated on news_visible', () => {
  let admin: string;
  let customer: { phone: string; token: string };
  let newsId: string;
  let origVisible: boolean | null = null;

  beforeAll(async () => {
    admin = await ownerToken();
    customer = await freshCustomer();
    // Record the starting toggle so the suite restores it (the toggle
    // is platform state, not per-test state).
    const cfg = await get('/admin/config', admin);
    const row = rowsOf(cfg.body).find((c) => c.key === 'news_visible');
    origVisible = isRecord(row?.value) ? row.value.visible === true : false;
    // Start hidden, whatever the shared DB held.
    await req('POST', '/admin/config', admin, {
      key: 'news_visible',
      value: { visible: false },
    });
    const { status, body } = await req('POST', '/news', admin, {
      title: 'خبر اختبار بوابة الأخبار',
      body: 'نص خبر الاختبار',
      source: 'إدارة المنصة',
      cat: 'أخبار المدينة',
    });
    expect([200, 201]).toContain(status);
    newsId = body.id as string;
  });

  afterAll(async () => {
    if (newsId) await req('DELETE', `/news/${newsId}`, admin);
    await req('POST', '/admin/config', admin, {
      key: 'news_visible',
      value: { visible: origVisible === true },
    });
  });

  it('guest GET /news is [] while the section is hidden', async () => {
    const pub = await get('/news');
    expect(pub.status).toBe(200);
    expect(Array.isArray(pub.body)).toBe(true);
    expect(rowsOf(pub.body).some((n) => n.id === newsId)).toBe(false);
  });

  it('owner GET /news/admin sees the item while hidden; a customer gets 403', async () => {
    const adm = await get('/news/admin', admin);
    expect(adm.status).toBe(200);
    expect(rowsOf(adm.body).some((n) => n.id === newsId)).toBe(true);
    const cus = await get('/news/admin', customer.token);
    expect(cus.status).toBe(403);
    const guest = await get('/news/admin');
    expect(guest.status).toBe(401);
  });

  it('owner enables news_visible -> guest GET /news sees the item; disable -> [] again', async () => {
    const on = await req('POST', '/admin/config', admin, {
      key: 'news_visible',
      value: { visible: true },
    });
    expect([200, 201]).toContain(on.status);
    const pub = await get('/news');
    expect(pub.status).toBe(200);
    expect(rowsOf(pub.body).some((n) => n.id === newsId)).toBe(true);
    const off = await req('POST', '/admin/config', admin, {
      key: 'news_visible',
      value: { visible: false },
    });
    expect([200, 201]).toContain(off.status);
    const pub2 = await get('/news');
    expect(pub2.status).toBe(200);
    expect(rowsOf(pub2.body).some((n) => n.id === newsId)).toBe(false);
  });
});
