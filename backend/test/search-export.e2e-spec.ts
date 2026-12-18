// F32 — search / filter / pagination + export completeness.
//
// Tests the REAL built API over HTTP (API_BASE, default
// http://localhost:3000) — the same surface the published app talks to.
// The local API must be running first (SEED=true, like test-e2e.py
// requires). OWNER_PASSWORD comes from env (R35 D-40 — never a
// hardcoded literal).
//
// Covers the F32 backend changes (all array shapes preserved):
//  - GET /admin/audit-log: limit/offset-free keyset paging (limit +
//    before/beforeId, no dupes/missing, DESC), q + action filters,
//    Arabic-normalised q.
//  - GET /admin/users/search: limit/offset paging over a common prefix,
//    Arabic normalisation (احمد finds أحمد).
//  - GET /finance/ledger: limit/offset paging, {items,total,truncated}
//    shape (paginated ledger — no longer a bare array).
//  - GET /notifications: keyset paging (before/beforeId), server q.
//  - GET /finance/approvals: limit/offset paging.
// The >200-row audit / >500-row ledger scale cases cannot be built
// through the HTTP API in reasonable time — they are verified with
// direct psql inserts + HTTP paging in the F32 report instead.
// NOTE on timeouts: this box runs 7 workers at once (load avg ~50),
// so a bcrypt register can take 5 s; the 300 s budget covers it.
import { lettersOnlyName } from './letters-name';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  action: string;
  bodyAr: string;
  code: string;
  createdAt: string;
  fullName: string;
  id: string;
  items: ApiBody[];
  label: string;
  length: number;
  resourceId: string;
  status: string;
  titleAr: string;
  token: string;
  total: number;
  truncated: boolean;
}
jest.setTimeout(300000);

const BASE = process.env.API_BASE || 'http://localhost:3000';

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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}
async function get(path: string, token?: string) {
  return req('GET', path, token);
}

async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
function nextPhone(): string {
  // 010 + 8 digits; Date.now slice + rotating suffix keeps rapid
  // successive registers unique.
  return `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
}

/** Register-only (unverified, hence pending) account. Returns its id. */
async function registerPending(
  fullName: string,
): Promise<{ id: string; phone: string }> {
  fullName = lettersOnlyName(fullName); // R61 letters-only fixture name
  const phone = nextPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName,
  });
  expect(status).toBe(201);
  expect(body.id).toBeTruthy();
  return { id: body.id, phone };
}

function isDescByCreatedAt(rows: ApiBody[]): boolean {
  for (let i = 1; i < rows.length; i++) {
    const a = String(rows[i - 1].createdAt || '');
    const b = String(rows[i].createdAt || '');
    if (a < b) return false;
  }
  return true;
}

describe('F32 search-export — audit log paging + filters', () => {
  let owner = '';
  const activatedIds: string[] = [];

  beforeAll(async () => {
    owner = await ownerToken();
  });

  it('owner activation writes audit rows that page without dupes or gaps', async () => {
    // 7 pending accounts -> 7 'user.activated' rows.
    // Full names need exactly four parts (register validates it).
    for (let i = 0; i < 7; i++) {
      const acc = await registerPending(`F32 تدقيق رقم ${i}`);
      const act = await req(
        'POST',
        `/admin/users/${acc.id}/activate`,
        owner,
        {},
      );
      expect([200, 201]).toContain(act.status);
      activatedIds.push(acc.id);
    }
    // Page with limit=3 through the whole log (seed + our rows).
    const seen = new Set<string>();
    const all: ApiBody[] = [];
    let before = '';
    let beforeId = '';
    let pages = 0;
    for (;;) {
      const qs = `?limit=3${before ? `&before=${encodeURIComponent(before)}&beforeId=${encodeURIComponent(beforeId)}` : ''}`;
      const r = await get('/admin/audit-log' + qs, owner);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      const rows = r.body as unknown as ApiBody[];
      pages++;
      expect(pages).toBeLessThan(200); // runaway guard
      for (const row of rows) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
        all.push(row);
      }
      if (rows.length < 3) break;
      const last = rows[rows.length - 1];
      before = last.createdAt;
      beforeId = last.id;
    }
    expect(isDescByCreatedAt(all)).toBe(true);
    for (const id of activatedIds) {
      expect(
        all.some((a) => a.action === 'user.activated' && a.resourceId === id),
      ).toBe(true);
    }
  });

  it('q narrows to the action text; action= narrows exactly', async () => {
    const byQ = await get('/admin/audit-log?q=user.activated&limit=100', owner);
    expect(byQ.status).toBe(200);
    expect(Array.isArray(byQ.body)).toBe(true);
    expect((byQ.body as unknown as ApiBody[]).length).toBeGreaterThanOrEqual(7);
    for (const row of byQ.body as unknown as ApiBody[])
      expect(row.action).toBe('user.activated');
    const byAction = await get(
      '/admin/audit-log?action=user.activated&limit=100',
      owner,
    );
    expect(byAction.status).toBe(200);
    for (const row of byAction.body as unknown as ApiBody[])
      expect(row.action).toBe('user.activated');
    expect((byAction.body as unknown as ApiBody[]).length).toBe(
      (byQ.body as unknown as ApiBody[]).length,
    );
    // Substring q also narrows (action contains 'activated').
    const bySub = await get('/admin/audit-log?q=activated&limit=100', owner);
    expect(bySub.status).toBe(200);
    for (const row of bySub.body as unknown as ApiBody[])
      expect(String(row.action)).toContain('activated');
  });

  it('limit clamps instead of erroring', async () => {
    const r = await get('/admin/audit-log?limit=5000', owner);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
  });
});

describe('F32 search-export — users/search paging + Arabic normalisation', () => {
  let owner = '';
  // Per-run prefix: re-running the spec adds more users with the same
  // prefix, so the paging test counts only this run's users.
  const RUN = String(Date.now()).slice(-6);
  const PREFIX = 'بحث' + RUN.replace(/\d/g, (d) => 'ابتثجحخدذر'[Number(d)]); // R61: letters-only unique token

  beforeAll(async () => {
    owner = await ownerToken();
    for (let i = 0; i < 10; i++)
      await registerPending(`${PREFIX} مستخدم رقم ${i}`);
    await registerPending('أحمد بحث اختبار مستخدم');
  });

  it('limit/offset pages cover a common prefix exactly once', async () => {
    const seen = new Set<string>();
    let total = 0;
    const pages: Array<[number, number]> = [
      [0, 4],
      [4, 4],
      [8, 2],
    ];
    for (const [offset, expected] of pages) {
      const r = await get(
        `/admin/users/search?q=${encodeURIComponent(PREFIX)}&limit=4&offset=${offset}`,
        owner,
      );
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      const rows = r.body as unknown as ApiBody[];
      expect(rows.length).toBe(expected);
      for (const u of rows) {
        expect(seen.has(u.id)).toBe(false);
        seen.add(u.id);
        expect(String(u.fullName)).toContain(PREFIX);
        total++;
      }
    }
    expect(total).toBe(10);
  });

  it('احمد (no hamza) finds أحمد (hamza)', async () => {
    const r = await get(
      '/admin/users/search?q=' + encodeURIComponent('احمد بحث') + '&limit=10',
      owner,
    );
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    expect(
      (r.body as unknown as ApiBody[]).some((u) =>
        String(u.fullName).includes('أحمد'),
      ),
    ).toBe(true);
  });
});

describe('F32 search-export — finance ledger + approvals paging', () => {
  let owner = '';
  const RUN = String(Date.now()).slice(-6);
  const COST_TAG = `F32 دفتر ${RUN}`;

  beforeAll(async () => {
    owner = await ownerToken();
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
    }).format(new Date()); // server day is Cairo, not UTC
    for (let i = 0; i < 3; i++) {
      const c = await req('POST', '/finance/costs', owner, {
        date: today,
        label: `${COST_TAG} ${i}`,
        amount: 10 + i,
      });
      expect([200, 201]).toContain(c.status);
    }
  });

  it('ledger pages with limit/offset, {items,total,truncated} shape, no dupes', async () => {
    const seen = new Set<string>();
    const all: ApiBody[] = [];
    let offset = 0;
    let total = -1;
    for (;;) {
      const r = await get(`/finance/ledger?limit=2&offset=${offset}`, owner);
      expect(r.status).toBe(200);
      // الدفتر مصفّح: {items,total,truncated} — total ثابت عبر
      // الصفحات وtruncated صادقة (فيه باقي بعد الصفحة دي ولا لا).
      expect(Array.isArray(r.body.items)).toBe(true);
      if (total === -1) total = r.body.total;
      expect(r.body.total).toBe(total);
      const rows = r.body.items;
      expect(r.body.truncated).toBe(offset + rows.length < total);
      for (const row of rows) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
        all.push(row);
      }
      offset += rows.length;
      if (rows.length < 2) break;
      expect(offset).toBeLessThan(5000); // runaway guard
    }
    // الصفحات غطّت الدفتر كله بالظبط: لا نقص ولا تكرار.
    expect(all.length).toBe(total);
    expect(
      all.filter((r) => String(r.label || '').includes(COST_TAG)).length,
    ).toBe(3);
  });

  it('approvals pages with limit/offset, no dupes', async () => {
    const seen = new Set<string>();
    let total = 0;
    for (const offset of [0, 3, 6]) {
      const r = await get(`/finance/approvals?limit=3&offset=${offset}`, owner);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      for (const row of r.body as unknown as ApiBody[]) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
        total++;
      }
      if ((r.body as unknown as ApiBody[]).length < 3) break;
    }
    expect(total).toBeGreaterThan(0);
  });
});

describe('F32 search-export — notifications keyset + server search', () => {
  let owner = '';
  const NOTIF_PREFIX = 'F32Notif مطعم';

  /** Verified customer (register + verify-phone) with a login token. */
  async function freshCustomer(): Promise<{ token: string }> {
    const phone = nextPhone();
    const { status, body } = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: 'F ثلاثة اثنان Notif عميل مصري أحمد',
    });
    expect(status).toBe(201);
    const v = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: body.code,
    });
    expect([200, 201]).toContain(v.status);
    return { token: v.body.token };
  }

  beforeAll(async () => {
    owner = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const cat = (cats.body as unknown as ApiBody[])[0];
    expect(cat && cat.id).toBeTruthy();
    // 4 vendor join requests -> 4 owner notifications ('طلب انضمام نشاط جديد').
    for (let i = 0; i < 4; i++) {
      const applicant = await freshCustomer();
      const v = await req('POST', '/vendors', applicant.token, {
        nameAr: `${NOTIF_PREFIX} ${i}`,
        categoryId: cat.id,
        city: 'ديرب نجم',
        area: 'وسط البلد',
        lat: 30.751545,
        lng: 31.457491,
      });
      expect([200, 201]).toContain(v.status);
    }
  });

  it('keyset pages cover the join notifications exactly once, newest first', async () => {
    const seen = new Set<string>();
    const all: ApiBody[] = [];
    let before = '';
    let beforeId = '';
    let pages = 0;
    for (;;) {
      const qs = `?limit=2${before ? `&before=${encodeURIComponent(before)}&beforeId=${encodeURIComponent(beforeId)}` : ''}`;
      const r = await get('/notifications' + qs, owner);
      expect(r.status).toBe(200);
      expect(Array.isArray(r.body)).toBe(true);
      const rows = r.body as unknown as ApiBody[];
      pages++;
      expect(pages).toBeLessThan(100); // runaway guard
      for (const row of rows) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
        all.push(row);
      }
      if (rows.length < 2) break;
      const last = rows[rows.length - 1];
      before = last.createdAt;
      beforeId = last.id;
    }
    expect(isDescByCreatedAt(all)).toBe(true);
    expect(
      all.filter(
        (n) =>
          String(n.titleAr || '').includes('انضمام') ||
          String(n.bodyAr || '').includes(NOTIF_PREFIX),
      ).length,
    ).toBeGreaterThanOrEqual(4);
  });

  it('server q finds the join notices and nothing else; nonsense q is empty', async () => {
    const hits = await get(
      '/notifications?q=' + encodeURIComponent('انضمام') + '&limit=100',
      owner,
    );
    expect(hits.status).toBe(200);
    expect(Array.isArray(hits.body)).toBe(true);
    expect((hits.body as unknown as ApiBody[]).length).toBeGreaterThanOrEqual(
      4,
    );
    for (const n of hits.body as unknown as ApiBody[]) {
      expect(String(n.titleAr || '') + String(n.bodyAr || '')).toContain(
        'انضمام',
      );
    }
    const miss = await get('/notifications?q=ZZZZF32NOMATCH&limit=100', owner);
    expect(miss.status).toBe(200);
    expect(miss.body).toEqual([]);
  });
});
