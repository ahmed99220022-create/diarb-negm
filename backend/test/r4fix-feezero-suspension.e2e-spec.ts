// R4-D420/R4-D421 (جولة 4 — G10/G12a):
// D420 تغيير الرسوم إلى 0/0 يسري مباشرة عند تاريخه بإشعار
// إعلامي واحد للتاجر وفريقه المالي — بلا «موافق» وبلا وقف.
// D421 تعليق/حظر الحساب إشعار عربي عام واحد في سجل صاحبه —
// بلا سبب/مدة/اعتراض، والمكرر بلا تغيير صفر.
// دلتا معرّفات بالضبط لكل مراقب. HTTP حقيقي على $API_BASE
// بقاعدة مزروعة طازجة (نفس نمط r4fix-notifications-gaps).

// R4-D445..D450: نص الإشعار يعرض التاريخ بالعربي («10 فبراير 2027»)
// لا ISO خامًا — التوقع بنفس الصيغة لا أضعف.
import { lettersOnlyName } from './letters-name';

// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  activationState: string;
  amountMonthly: number;
  body: ApiBody;
  bodyAr: string;
  bystander: ApiBody[];
  code: string;
  commOwner: ApiBody[];
  commissionPercent: number;
  effectiveDate: string;
  id: string;
  isRead: boolean;
  items: ApiBody[];
  message: string;
  name: string;
  needsAgreement: boolean;
  needsPayment: boolean;
  noPerm: ApiBody[];
  otherOwner: ApiBody[];
  owner: ApiBody[];
  payEmp: ApiBody[];
  pendingTerms: ApiBody;
  phone: string;
  powersOn: boolean;
  previousStatus: string;
  resourceId: string;
  slug: string;
  status: string;
  titleAr: string;
  token: string;
  type: string;
  victim: ApiBody[];
  zeroOwner: ApiBody[];
};
// A locally built actor (fresh user/customer): identity fields are
// always present, the rest of the API shape is not.
type ApiEntity = Partial<ApiBody> &
  Pick<ApiBody, 'id' | 'token' | 'phone' | 'name'>;

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
const MONTHS_AR_T = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
];
const dateArT = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return `${Number(d)} ${MONTHS_AR_T[Number(m) - 1]} ${y}`;
};
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

// P2-2: run-daily-job refuses FUTURE dates by design. Time travel
// backdates the synthetic rows and runs the job for TODAY — the
// guard is never relaxed. Missing DATABASE_URL = loud failure.
type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: ApiBody[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: { connectionString?: string }) => PgClient;
async function dbUpdate(sql: string, params: unknown[]): Promise<void> {
  if (!process.env.DATABASE_URL)
    throw new Error('DATABASE_URL env var is required for backdating');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Client } = require('pg') as { Client: PgClientCtor };
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const r = await client.query(sql, params);
    if (r.rowCount !== 1)
      throw new Error(`backdating touched ${r.rowCount} rows: ${sql}`);
  } finally {
    await client.end();
  }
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}
let seq = 0;
const freshPhone = () => `015${String(Date.now()).slice(-7)}${seq++ % 10}`;
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function freshCustomer(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return {
    id: r.body.id,
    phone,
    token: v.body.token,
    name,
  };
}
async function login(phone: string) {
  const r = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function bell(token: string): Promise<ApiBody[]> {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return Array.isArray(r.body) ? r.body : (r.body.items ?? []);
}
async function snap(people: Record<string, ApiEntity>) {
  const out: Record<string, Set<string>> = {};
  for (const [k, p] of Object.entries(people))
    out[k] = new Set((await bell(p.token)).map((n) => n.id));
  return out;
}
async function delta(
  people: Record<string, ApiEntity>,
  before: Record<string, Set<string>>,
) {
  const fresh: Record<string, ApiBody[]> = {};
  for (const [k, p] of Object.entries(people)) {
    fresh[k] = (await bell(p.token)).filter((n) => !before[k].has(n.id));
  }
  return fresh;
}
const cairoToday = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
const shiftDays = (ymd: string, n: number) => {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('r4fix feezero + suspension D420/D421', () => {
  let admin = '';
  let restCat = '';

  async function makeVendor(
    owner: Pick<ApiBody, 'id' | 'phone' | 'token'>,
    name: string,
    approveBody: Record<string, unknown>,
  ) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: `${name} ${Date.now()}-${seq++}`,
      categoryId: restCat,
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      ownerId: owner.id,
      categoryId: restCat,
      ...approveBody,
    });
    expect([200, 201]).toContain(ap.status);
    owner.token = await login(owner.phone);
    return join.body;
  }
  async function invite(
    owner: Pick<ApiBody, 'token'>,
    vendorId: string,
    emp: Pick<ApiBody, 'name' | 'phone' | 'token'>,
    permissions: string[],
  ) {
    const inv = await req(
      'POST',
      `/vendors/${vendorId}/team-invitations`,
      owner.token,
      {
        name: emp.name,
        phone: emp.phone,
        role: 'staff',
        permissions,
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
  }
  async function activation(vendorId: string, token: string) {
    const r = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/activation`,
      token,
    );
    expect(r.status).toBe(200);
    return r.body;
  }
  async function tryProduct(token: string, vendorId: string) {
    return req('POST', `/vendors/${vendorId}/products`, token, {
      description: 'وصف منتج اختبار صفر رسوم',
      nameAr: `منتج صفر ${Date.now()}-${seq++}`,
      categoryId: restCat,
      price: 50,
      stock: 10,
      kind: 'product',
    });
  }
  async function changeFees(vendorId: string, dto: Record<string, unknown>) {
    return req(
      'POST',
      `/subscriptions/vendor/${vendorId}/change-fees`,
      admin,
      dto,
    );
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await req('GET', '/categories', admin);
    restCat = must(
      (cats.body as unknown as ApiBody[]).find((c) => c.slug === 'restaurants'),
    ).id;
    expect(restCat).toBeTruthy();
  });

  it('D420 سريان اليوم: 0/0 يطبق مباشرة بلا موافق/وقف، إعلامي +1 تاجر ومالي فقط', async () => {
    const owner = await freshCustomer('صاحب نشاط صفر اليوم اختبار');
    const vendor = await makeVendor(owner, 'مطعم صفر اليوم', {
      revenueModel: 'both',
      amountMonthly: 500,
      commissionPercent: 10,
    });
    const agreed = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(agreed.status);
    const receipt = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-receipt`,
      owner.token,
      {
        method: 'cash',
        amount: 500,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receipt.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect((await activation(vendor.id, owner.token)).activationState).toBe(
      'active',
    );

    const payEmp = await freshCustomer('موظف مالي صفر اليوم اختبار');
    const noPerm = await freshCustomer('موظف بلا صلاحية صفر اختبار');
    const otherOwner = await freshCustomer('صاحب نشاط آخر صفر اختبار');
    await makeVendor(otherOwner, 'مطعم آخر صفر', {
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    await invite(owner, vendor.id, payEmp, ['payments.view']);
    await invite(owner, vendor.id, noPerm, ['orders.view']);

    const people = { owner, payEmp, noPerm, otherOwner };
    const before = await snap(people);
    const ch = await changeFees(vendor.id, {
      amountMonthly: 0,
      commissionPercent: 0,
      revenueModel: 'both',
      effectiveDate: cairoToday(),
    });
    expect([200, 201]).toContain(ch.status);
    const view = await activation(vendor.id, owner.token);
    expect(view.activationState).toBe('active');
    expect(view.powersOn).toBe(true);
    expect(view.pendingTerms).toBeFalsy();
    expect(view.needsAgreement).toBe(false);
    expect(view.needsPayment).toBe(false);

    const fresh = await delta(people, before);
    expect(fresh.owner).toHaveLength(1);
    expect(fresh.owner[0].titleAr).toContain('بقت صفر');
    expect(fresh.owner[0].bodyAr).toContain('من غير اشتراك ولا عمولة');
    expect(fresh.owner[0].bodyAr).not.toContain('هيقف مؤقتًا لحد ما تكمل');
    expect(fresh.owner[0].bodyAr).not.toContain('ادفع الاشتراك وأرسل الإيصال');
    expect(fresh.payEmp).toHaveLength(1);
    expect(fresh.payEmp[0].titleAr).toContain('بقت صفر');
    expect(fresh.noPerm).toHaveLength(0);
    expect(fresh.otherOwner).toHaveLength(0);
    const prod = await tryProduct(owner.token, vendor.id);
    expect([200, 201]).toContain(prod.status);
  });

  it('D420 مستقبلي: إعلامي واحد عند الإنشاء، تطبيق صامت عند التاريخ بلا موافق', async () => {
    const owner = await freshCustomer('صاحب نشاط صفر مستقبلي اختبار');
    const vendor = await makeVendor(owner, 'مطعم صفر مستقبلي', {
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    const agreed = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(agreed.status);
    expect((await activation(vendor.id, owner.token)).activationState).toBe(
      'active',
    );
    const payEmp = await freshCustomer('موظف مالي صفر مستقبلي اختبار');
    await invite(owner, vendor.id, payEmp, ['payments.view']);

    const eff = shiftDays(cairoToday(), 5);
    const people = { owner, payEmp };
    const before = await snap(people);
    const ch = await changeFees(vendor.id, {
      commissionPercent: 0,
      effectiveDate: eff,
    });
    expect([200, 201]).toContain(ch.status);
    let view = await activation(vendor.id, owner.token);
    expect(view.activationState).toBe('active');
    expect(view.powersOn).toBe(true);
    expect(view.pendingTerms.amountMonthly).toBe(0);
    expect(view.pendingTerms.commissionPercent).toBe(0);
    expect(view.pendingTerms.effectiveDate).toBe(eff);
    expect(view.needsAgreement).toBe(false);
    let fresh = await delta(people, before);
    expect(fresh.owner).toHaveLength(1);
    expect(fresh.owner[0].titleAr).toContain('هتبقى صفر');
    expect(fresh.owner[0].bodyAr).toContain(dateArT(eff));
    expect(fresh.payEmp).toHaveLength(1);
    // شغال بالقديم قبل التاريخ، وضغطة موافق زائدة لا تطبق بدري ولا تُشعر
    expect([200, 201]).toContain(
      (await tryProduct(owner.token, vendor.id)).status,
    );
    const staleAgree = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(staleAgree.status);
    view = await activation(vendor.id, owner.token);
    expect(view.pendingTerms).toBeTruthy();
    fresh = await delta(people, before);
    expect(fresh.owner).toHaveLength(1);
    expect(fresh.payEmp).toHaveLength(1);

    await dbUpdate(
      `UPDATE vendors
          SET "pendingTerms" = jsonb_set(
            "pendingTerms", '{effectiveDate}', to_jsonb($2::text))
        WHERE id = $1 AND "pendingTerms" IS NOT NULL`,
      [vendor.id, cairoToday()],
    );
    const job = await req('POST', '/subscriptions/admin/run-daily-job', admin, {
      date: cairoToday(),
    });
    expect([200, 201]).toContain(job.status);
    view = await activation(vendor.id, owner.token);
    expect(view.activationState).toBe('active');
    expect(view.powersOn).toBe(true);
    expect(view.pendingTerms).toBeFalsy();
    fresh = await delta(people, before);
    expect(fresh.owner).toHaveLength(1);
    expect(fresh.payEmp).toHaveLength(1);
    expect([200, 201]).toContain(
      (await tryProduct(owner.token, vendor.id)).status,
    );
  });

  it('D420 رفع من 0/0 لمكوّن >0: مسار الموافقة الكامل يعود', async () => {
    const owner = await freshCustomer('صاحب نشاط رفع من صفر اختبار');
    const vendor = await makeVendor(owner, 'مطعم رفع من صفر', {
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect((await activation(vendor.id, owner.token)).activationState).toBe(
      'active',
    );
    const before = await snap({ owner });
    const ch = await changeFees(vendor.id, {
      amountMonthly: 0,
      commissionPercent: 5,
      revenueModel: 'both',
      effectiveDate: cairoToday(),
    });
    expect([200, 201]).toContain(ch.status);
    const view = await activation(vendor.id, owner.token);
    expect(view.activationState).toBe('paused_terms');
    expect(view.powersOn).toBe(false);
    expect(view.needsAgreement).toBe(true);
    const fresh = await delta({ owner }, before);
    expect(
      fresh.owner.some((n) => String(n.titleAr).includes('اضغط موافق')),
    ).toBe(true);
    expect((await tryProduct(owner.token, vendor.id)).status).toBe(403);
    const agreed = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(agreed.status);
    expect((await activation(vendor.id, owner.token)).activationState).toBe(
      'active',
    );
    expect([200, 201]).toContain(
      (await tryProduct(owner.token, vendor.id)).status,
    );
  });

  it('D420 ضوابط: مكوّن واحد يبقي الآخر، D501 فارغ/مماثل/صفر-من-صفر بلا أثر، تجربة 0/0', async () => {
    // مكوّن واحد: تصفير الاشتراك يبقي العمولة — لا تطبيق مباشر
    const owner = await freshCustomer('صاحب نشاط مكوّن واحد اختبار');
    const vendor = await makeVendor(owner, 'مطعم مكوّن واحد', {
      revenueModel: 'both',
      amountMonthly: 500,
      commissionPercent: 10,
    });
    await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    const receipt = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-receipt`,
      owner.token,
      {
        method: 'cash',
        amount: 500,
      },
    );
    await req(
      'POST',
      `/subscriptions/receipts/${receipt.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect((await activation(vendor.id, owner.token)).activationState).toBe(
      'active',
    );
    const eff = shiftDays(cairoToday(), 7);
    const ch = await changeFees(vendor.id, {
      amountMonthly: 0,
      effectiveDate: eff,
    });
    expect([200, 201]).toContain(ch.status);
    const view = await activation(vendor.id, owner.token);
    expect(view.pendingTerms.amountMonthly).toBe(0);
    expect(view.pendingTerms.commissionPercent).toBe(10);
    expect(view.activationState).toBe('active');

    // D501: فارغ ومماثل على عمولة قائمة — رفض عربي بلا إشعار/أثر
    const commOwner = await freshCustomer('صاحب نشاط رفض فارغ اختبار');
    const commVendor = await makeVendor(commOwner, 'مطعم رفض فارغ', {
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    await req(
      'POST',
      `/subscriptions/vendor/${commVendor.id}/agree-terms`,
      commOwner.token,
      {},
    );
    const before = await snap({ commOwner });
    for (const dto of [
      { effectiveDate: cairoToday() },
      { commissionPercent: 10, effectiveDate: cairoToday() },
      { commissionPercent: '', effectiveDate: cairoToday() },
    ]) {
      const bad = await changeFees(commVendor.id, dto);
      expect(bad.status).toBe(400);
      expect(String(bad.body?.message ?? '')).toMatch(/[\u0600-\u06FF]/);
    }
    expect((await delta({ commOwner }, before)).commOwner).toHaveLength(0);
    expect(
      (await activation(commVendor.id, commOwner.token)).pendingTerms,
    ).toBeFalsy();

    // صفر-من-صفر صريح مرفوض بلا أثر (D501 يسبق التطبيق المباشر)
    const zeroOwner = await freshCustomer('صاحب نشاط صفر من صفر اختبار');
    const zeroVendor = await makeVendor(zeroOwner, 'مطعم صفر من صفر', {
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    const zBefore = await snap({ zeroOwner });
    const zBad = await changeFees(zeroVendor.id, {
      amountMonthly: 0,
      commissionPercent: 0,
      revenueModel: 'both',
      effectiveDate: cairoToday(),
    });
    expect(zBad.status).toBe(400);
    expect((await delta({ zeroOwner }, zBefore)).zeroOwner).toHaveLength(0);
    expect(
      (await activation(zeroVendor.id, zeroOwner.token)).activationState,
    ).toBe('active');

    // انتهاء تجربة 0/0 سليم أصلًا: تفعيل مباشر (ضابط)
    const trialOwner = await freshCustomer('صاحب نشاط تجربة صفر اختبار');
    const trialVendor = await makeVendor(trialOwner, 'مطعم تجربة صفر', {
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
      activationMode: 'trial',
      trialDays: 2,
    });
    expect(
      (await activation(trialVendor.id, trialOwner.token)).activationState,
    ).toBe('trial');
    await dbUpdate(
      `UPDATE vendors SET "trialEndsAt" = $2::date WHERE id = $1`,
      [trialVendor.id, shiftDays(cairoToday(), -1)],
    );
    const job = await req('POST', '/subscriptions/admin/run-daily-job', admin, {
      date: cairoToday(),
    });
    expect([200, 201]).toContain(job.status);
    const tView = await activation(trialVendor.id, trialOwner.token);
    expect(tView.activationState).toBe('active');
    expect(tView.powersOn).toBe(true);
  });

  it('D421 تعليق ثم فك: إشعار عام +1 في سجل صاحبه، رفض دخول عربي، لا تسريب', async () => {
    const victim = await freshCustomer('مستخدم تعليق حساب اختبار عام');
    const bystander = await freshCustomer('مستخدم شاهد تعليق اختبار عام');
    const before = await snap({ victim, bystander });

    const susp = await req('PATCH', `/admin/users/${victim.id}/status`, admin, {
      status: 'suspended',
    });
    expect(susp.status).toBe(200);
    expect(susp.body.previousStatus).toBe('active');
    const denied = await req('POST', '/auth/login', undefined, {
      phone: victim.phone,
      password: 'TestPass2026!',
    });
    expect(denied.status).toBe(401);
    expect(String(denied.body?.message ?? '')).toContain('موقوف');
    expect(String(denied.body?.message ?? '')).not.toContain('suspended');
    // مكرر بلا تغيير: لا إشعار ثانٍ
    const again = await req(
      'PATCH',
      `/admin/users/${victim.id}/status`,
      admin,
      { status: 'suspended' },
    );
    expect(again.status).toBe(200);
    expect(again.body.previousStatus).toBe('suspended');

    const back = await req('PATCH', `/admin/users/${victim.id}/status`, admin, {
      status: 'active',
    });
    expect(back.status).toBe(200);
    victim.token = await login(victim.phone);
    const fresh = await delta({ victim, bystander }, before);
    expect(fresh.victim).toHaveLength(1);
    expect(fresh.victim[0].type).toBe('account');
    expect(fresh.victim[0].titleAr).toBe('تم تعليق حسابك');
    expect(fresh.victim[0].bodyAr).toContain('تواصل مع الدعم');
    expect(fresh.victim[0].bodyAr).not.toMatch(/سبب|لأن|اعتراض|استئناف/);
    expect(fresh.victim[0].isRead).toBe(false);
    expect(fresh.bystander).toHaveLength(0);
    // التدقيق باقٍ كما كان
    const audit = await req(
      'GET',
      '/admin/audit-log?action=user.suspended&limit=50',
      admin,
    );
    expect(audit.status).toBe(200);
    expect(
      (audit.body as unknown as ApiBody[]).some(
        (a) => a.resourceId === victim.id,
      ),
    ).toBe(true);
  });

  it('D421 انتقالات موقوف/محظور: إشعار لكل انتقال فعلي، والمكرر صفر، والفك بلا نسخة', async () => {
    const victim = await freshCustomer('مستخدم حظر حساب اختبار عام');
    const bystander = await freshCustomer('مستخدم شاهد حظر اختبار عام');
    const before = await snap({ victim, bystander });
    for (const status of ['suspended', 'banned', 'banned']) {
      const r = await req('PATCH', `/admin/users/${victim.id}/status`, admin, {
        status,
      });
      expect(r.status).toBe(200);
    }
    const denied = await req('POST', '/auth/login', undefined, {
      phone: victim.phone,
      password: 'TestPass2026!',
    });
    expect(denied.status).toBe(401);
    expect(String(denied.body?.message ?? '')).toContain('محظور');
    expect(String(denied.body?.message ?? '')).not.toContain('banned');
    const back = await req('PATCH', `/admin/users/${victim.id}/status`, admin, {
      status: 'active',
    });
    expect(back.status).toBe(200);
    victim.token = await login(victim.phone);
    const fresh = await delta({ victim, bystander }, before);
    expect(fresh.victim).toHaveLength(2);
    expect(fresh.victim.map((n) => n.titleAr).sort()).toEqual(
      ['تم تعليق حسابك', 'تم حظر حسابك'].sort(),
    );
    expect(fresh.bystander).toHaveLength(0);
  });
});
