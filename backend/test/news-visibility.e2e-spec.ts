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

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = await res.json().catch(() => ({}));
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
  const body = await res.json().catch(() => ({}));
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
    const row = Array.isArray(cfg.body)
      ? cfg.body.find((c: any) => c.key === 'news_visible')
      : null;
    origVisible = row ? !!(row.value as any)?.visible : false;
    // Start hidden, whatever the shared DB held.
    await req('POST', '/admin/config', admin, {
      key: 'news_visible',
      value: { visible: false },
    });
    const { status, body } = await req('POST', '/news', admin, {
      title: 'خبر اختبار بوابة الأخبار',
      body: 'نص خبر الاختبار',
      source: 'إدارة المنصة',
      cat: 'عام',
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
    expect((pub.body as any[]).some((n) => n.id === newsId)).toBe(false);
  });

  it('owner GET /news/admin sees the item while hidden; a customer gets 403', async () => {
    const adm = await get('/news/admin', admin);
    expect(adm.status).toBe(200);
    expect((adm.body as any[]).some((n) => n.id === newsId)).toBe(true);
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
    expect((pub.body as any[]).some((n) => n.id === newsId)).toBe(true);
    const off = await req('POST', '/admin/config', admin, {
      key: 'news_visible',
      value: { visible: false },
    });
    expect([200, 201]).toContain(off.status);
    const pub2 = await get('/news');
    expect(pub2.status).toBe(200);
    expect((pub2.body as any[]).some((n) => n.id === newsId)).toBe(false);
  });
});
