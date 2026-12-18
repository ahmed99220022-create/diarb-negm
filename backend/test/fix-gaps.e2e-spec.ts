// Finish-line SMALL-GAPS slice (2026-12-07).
//
// Tests the REAL built API over HTTP (http://localhost:3000 by
// default, or $API_BASE) — the same surface the published app talks
// to. The local API must be running first (run-all.sh boots it, like
// test-e2e.py requires). Same pattern as app.e2e-spec.ts:
// OWNER_PASSWORD + SEED_DEFAULT_PASSWORD come from env vars (R35
// D-40 — never a hardcoded literal).
//
// 1. Company-task delete: DELETE /admin/company-tasks/:id existed
//    (R64 D1 #9, owner-only) but no UI button ever called it. Owner
//    delete -> 200 + row gone + audit row; non-owner -> 403; repeat /
//    non-UUID -> 404.
// 2. Customer cancels his OWN viewing request: the server route
//    already allowed it (PATCH /viewing-requests/:id/status
//    {cancelled}, own customer, pending/confirmed only) but the
//    «طلباتي» cancel button never rendered for kind 'viewing'.
//    Own -> 200; another customer -> 403; cancelled is terminal.
// 3. «13 sections» claim: a FRESH seed now plants the same 13
//    departments the spec and the frontend demo seed list
//    (full-audit §3.16 was NOT-VERIFIED on 3). Precondition: the
//    test DB was seeded by THIS build (the heal only seeds an empty
//    departments table — a DB seeded by an older build keeps the
//    owner's 3 by design).
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  body: string;
  code: string;
  deleted: boolean;
  e2e: string;
  getUTCDate: string;
  getUTCDay: string;
  id: string;
  nameAr: string;
  py: string;
  rows: ApiRow[];
  setUTCDate: string;
  sh: string;
  status: string;
  token: string;
  ts: string;
}
function rowsOf(body: ApiRow): ApiRow[] {
  return body as unknown as ApiRow[];
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

const EXPECTED_DEPARTMENTS = [
  'خدمة المستخدمين',
  'المبيعات والأنشطة التجارية',
  'متابعة الطلبات',
  'العمليات والتشغيل',
  'إدارة فريق التوصيل',
  'الحسابات والمالية',
  'التسويق والإعلانات',
  'مراجعة وتوثيق الأنشطة',
  'الدعم الفني',
  'إدارة الشكاوى',
  'إدارة الاشتراكات',
  'إدارة البيانات',
  'الموارد البشرية',
];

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

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'GAPS test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { phone, token: v.body.token };
}

async function estateVendorId(): Promise<{
  vendorId: string;
  posterToken: string;
}> {
  const poster = await req('POST', '/auth/login', undefined, {
    phone: '01000000010',
    password: seedPassword(),
  });
  expect([200, 201]).toContain(poster.status);
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const estateVendor = (vendors.body as unknown as ApiRow[]).find((v) =>
    v.nameAr.includes('مكتب النجم للعقارات'),
  ) as ApiRow;
  expect(estateVendor).toBeTruthy();
  const vendorId = estateVendor.id;
  const hs = await req(
    'PATCH',
    `/vendors/${vendorId}/viewing-hours`,
    poster.body.token,
    {
      fromTime: '10:00',
      toTime: '18:00',
      days: [5, 6],
    },
  );
  expect([200, 201]).toContain(hs.status);
  return { vendorId, posterToken: poster.body.token };
}

function nextFriday(daysAhead: number): string {
  const d = new Date(Date.now() + daysAhead * 86400000);
  while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

describe('GAPS-1 — company-task delete (owner-only, R64 D1 #9)', () => {
  it('owner deletes a task -> 200 + gone + audit; customer -> 403; repeat / bad id -> 404', async () => {
    const admin = await ownerToken();
    const created = await req('POST', '/tasks', admin, {
      sourceType: 'ops_issue',
      titleAr: 'مهمة اختبار الحذف GAPS-1',
      priority: 'medium',
      dueDate: new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10),
    });
    expect([200, 201]).toContain(created.status);
    const taskId = created.body.id;
    expect(taskId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    const listed = await get('/tasks', admin);
    expect(listed.status).toBe(200);
    expect(
      (listed.body as unknown as ApiRow[]).some((t) => t.id === taskId),
    ).toBe(true);

    const customer = await freshCustomer();
    expect(
      (await req('DELETE', `/admin/company-tasks/${taskId}`, customer.token))
        .status,
    ).toBe(403);
    // Still there after the refused delete.
    expect(
      rowsOf((await get('/tasks', admin)).body).some(
        (t: ApiRow) => t.id === taskId,
      ),
    ).toBe(true);

    const del = await req('DELETE', `/admin/company-tasks/${taskId}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    expect(
      rowsOf((await get('/tasks', admin)).body).some(
        (t: ApiRow) => t.id === taskId,
      ),
    ).toBe(false);

    const audit = await get('/admin/audit-log', admin);
    expect(audit.status).toBe(200);
    const rows = Array.isArray(audit.body) ? audit.body : audit.body.rows || [];
    expect(
      rows.some(
        (r: ApiRow) =>
          JSON.stringify(r).includes('company_task.deleted') &&
          JSON.stringify(r).includes(taskId),
      ),
    ).toBe(true);

    expect(
      (await req('DELETE', `/admin/company-tasks/${taskId}`, admin)).status,
    ).toBe(404);
    expect(
      (await req('DELETE', '/admin/company-tasks/not-a-uuid', admin)).status,
    ).toBe(404);
  }, 60000); // many sequential HTTP calls; default 5 s is tight under parallel-worker load
});

describe('GAPS-2 — customer cancels his OWN viewing request', () => {
  it('own pending -> 200 cancelled; another customer -> 403; cancelled is terminal', async () => {
    const { vendorId } = await estateVendorId();
    const customerA = await freshCustomer();
    const customerB = await freshCustomer();
    const dateA = nextFriday(30);
    const dateB = nextFriday(37);

    const vrA = await req('POST', '/viewing-requests', customerA.token, {
      vendorId,
      date: dateA,
      startTime: '17:00',
    });
    expect(vrA.status).toBe(201);
    expect(vrA.body.status).toBe('pending');
    const idA = vrA.body.id;

    // Another customer may not cancel it.
    const foreign = await req(
      'PATCH',
      `/viewing-requests/${idA}/status`,
      customerB.token,
      { status: 'cancelled' },
    );
    expect(foreign.status).toBe(403);
    const still = await req('GET', `/viewing-requests/${idA}`, customerA.token);
    expect(still.body.status).toBe('pending');

    // The owner cancels his own pending request.
    const cx = await req(
      'PATCH',
      `/viewing-requests/${idA}/status`,
      customerA.token,
      { status: 'cancelled' },
    );
    expect([200, 201]).toContain(cx.status);
    expect(cx.body.status).toBe('cancelled');

    // Cancelled is terminal. For the owning customer the role gate
    // fires first: a customer may only cancel his own pending/confirmed
    // request, any other move is 403 (setViewingRequestStatus: the
    // else-branch throws Forbidden). Terminality itself is enforced
    // on the vendor/owner side — the transition map has no exits from
    // 'cancelled', so an owner confirm is 400.
    expect(
      (
        await req('PATCH', `/viewing-requests/${idA}/status`, customerA.token, {
          status: 'confirmed',
        })
      ).status,
    ).toBe(403);
    const admin0 = await ownerToken();
    expect(
      (
        await req('PATCH', `/viewing-requests/${idA}/status`, admin0, {
          status: 'confirmed',
        })
      ).status,
    ).toBe(400);

    // A confirmed request is cancellable by its owner too.
    const vrB = await req('POST', '/viewing-requests', customerB.token, {
      vendorId,
      date: dateB,
      startTime: '11:00',
    });
    expect(vrB.status).toBe(201);
    const idB = vrB.body.id;
    const admin = await ownerToken();
    expect(
      (
        await req('PATCH', `/viewing-requests/${idB}/status`, admin, {
          status: 'confirmed',
        })
      ).status,
    ).toBe(200);
    const cxB = await req(
      'PATCH',
      `/viewing-requests/${idB}/status`,
      customerB.token,
      { status: 'cancelled' },
    );
    expect([200, 201]).toContain(cxB.status);
    expect(cxB.body.status).toBe('cancelled');

    // The owner may NOT confirm someone else's request via the
    // customer path — status changes other than own-cancel are
    // vendor/owner-only (a customer confirming his own is 403).
    const vrC = await req('POST', '/viewing-requests', customerA.token, {
      vendorId,
      date: nextFriday(44),
      startTime: '11:00',
    });
    expect(vrC.status).toBe(201);
    expect(
      (
        await req(
          'PATCH',
          `/viewing-requests/${vrC.body.id}/status`,
          customerA.token,
          { status: 'confirmed' },
        )
      ).status,
    ).toBe(403);
  }, 60000); // many sequential HTTP calls; default 5 s trips under parallel-worker load (round 2: 5005 ms)
});

describe('GAPS-4 — «13 sections»: fresh seed plants 13 departments', () => {
  it('GET /admin/departments lists all 13 spec departments', async () => {
    const admin = await ownerToken();
    const deps = await get('/admin/departments', admin);
    expect(deps.status).toBe(200);
    const names = (deps.body as unknown as ApiRow[]).map((d) => d.nameAr);
    for (const name of EXPECTED_DEPARTMENTS) {
      expect(names).toContain(name);
    }
    expect(names.length).toBeGreaterThanOrEqual(13);
  });
});
