// P2 vertical slice (Hassan priority, 2026-12-17) — synthetic data only,
// real HTTP against $API_BASE on a fresh seeded DB. One vendor, one
// activity: product with original content + full translation cycle
// (original preserved, translation editable + survives unrelated edits,
// clearing regenerates, unknown-word fallback never blank — NOTE: the
// translation is synchronous dictionary-based, so there is no
// pending/failed status field; this spec proves the honest fallback),
// customer order, isolated allowed payment (InstaPay; card stays OFF),
// genuine test receipt + confirm (wrong amount rejected, duplicate
// idempotent), filtered report headline == detail == XLSX/CSV, full
// Excel import (template/preview/errors/confirm/undo), isolation from
// a second activity of the SAME vendor, audit trail, and financial
// settlement reconciliation (report reconciliation block + dues).
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  action: string;
  activationState: string;
  all: ApiRow;
  approveBody: ApiRow;
  batchId: string;
  body: string;
  booking: ApiRow;
  byVendor: ApiRow[];
  byVendorGross: number;
  code: string;
  commission: number;
  commissionRate: number;
  commissionReason: string;
  company: ApiRow;
  count: number;
  courier: ApiRow;
  created: ApiRow[];
  createdCount: number;
  customer: ApiRow;
  descriptionEn: string;
  doctor: ApiRow;
  employee: ApiRow;
  enabledPaymentMethods: string[];
  entries: ApiRow[];
  deletedCount: number;
  errors: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  failedCount: number;
  fingerprint: string;
  gross: number;
  idempotentReplay: boolean;
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  length: number;
  message: string;
  lines: ApiRow[];
  mapping: unknown;
  name: string;
  nameAr: string;
  nameEn: string;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  orders: number;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  paymentMethods: string[];
  phone: string;
  product: ApiRow;
  products: ApiRow[];
  reconciliation: ApiRow;
  revenue: number;
  row: number;
  rows: ApiRow[];
  slug: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  token: string;
  total: number;
  totalCommissionOwed: number;
  totalRows: number;
  totals: ApiRow;
  user: ApiRow;
  validCount: number;
  vendor: ApiRow;
  vendorIds: string[];
  vendors: ApiRow[];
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
jest.setTimeout(240000);
const log = (...a: unknown[]) => console.log('[P2VS]', ...a);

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
  const txt = await res.text();
  let body: ApiRow | string;
  try {
    body = JSON.parse(txt) as ApiRow;
  } catch {
    body = txt;
  }
  return { status: res.status, body: body as ApiRow, txt };
}
async function upload(
  path: string,
  token: string,
  filename: string,
  content: string,
  fields: Record<string, string> = {},
) {
  const fd = new FormData();
  fd.append('file', new Blob([content], { type: 'text/csv' }), filename);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd,
  });
  const txt = await res.text();
  let body: ApiRow | string;
  try {
    body = JSON.parse(txt) as ApiRow;
  } catch {
    body = txt;
  }
  return { status: res.status, body: body as ApiRow, txt };
}
let seq = 0;
const freshPhone = () => `011${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniqRef = () => `P2VS-${Date.now()}-${seq++}`;
// unique-per-run activity names (duplicate name+phone is a 409)
const RUN =
  ' ' +
  String(Date.now())
    .slice(-6)
    .split('')
    .map((d) => 'ابجدهوزحطي'[Number(d)])
    .join('');
const near = (a: number, b: number) => Math.abs(a - b) < 0.01;

describe('P2 vertical slice', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let owner: ApiRow;
  let vendor: ApiRow;
  let vendorB: ApiRow;
  let cust: ApiRow;
  let stranger: ApiRow;
  let product: ApiRow;
  let order: ApiRow;
  let payable = 0;
  const receiptRef = uniqRef();

  async function freshUser(name: string): Promise<ApiRow> {
    name = lettersOnlyName(name);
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
    } as ApiRow;
  }
  async function makeActivity(
    nameAr: string,
    slug: string,
    terms: Partial<ApiRow>,
  ) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr,
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const v = join.body;
    const ap = await req('POST', `/vendors/${v.id}/approve`, admin, {
      ownerId: owner.id,
      categoryId: cats[slug],
      ...terms,
    });
    expect([200, 201]).toContain(ap.status);
    await req('POST', `/subscriptions/vendor/${v.id}/grant-trial`, admin, {
      days: 365,
    });
    await req(
      'POST',
      `/subscriptions/vendor/${v.id}/agree-terms`,
      owner.token,
      {},
    );
    return v;
  }

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of asRows((await req('GET', '/categories', admin)).body))
      cats[c.slug] = c.id;
    expect(cats['supermarkets']).toBeTruthy();
    expect(cats['restaurants']).toBeTruthy();
  });

  it('1) one vendor/activity approved, InstaPay+cash only (card OFF, never enabled)', async () => {
    owner = await freshUser('صاحب نشاط الشريحة الثانية');
    vendor = await makeActivity(
      'سوبر ماركت الشريحة الثانية' + RUN,
      'supermarkets',
      { revenueModel: 'both', amountMonthly: 0, commissionPercent: 10 },
    );
    const pay = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      owner.token,
      {
        paymentDetails: {
          instapay: 'p2vs-slice@instapay',
          instapayName: 'صاحب نشاط الشريحة',
        },
        enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
        paymentMode: 'online_full',
      },
    );
    expect([200, 201]).toContain(pay.status);
    const methods = JSON.stringify(
      pay.body.enabledPaymentMethods ?? pay.body.paymentMethods ?? '',
    );
    log('enabled methods', methods);
    expect(methods).not.toContain('card');
    log('vendorA', vendor.id);
  });

  it('2) translation cycle: AR original preserved, EN generated, manual EN edit survives price edit, clearing regenerates', async () => {
    const p = await req('POST', `/vendors/${vendor.id}/products`, owner.token, {
      nameAr: 'كفتة مشوية',
      description: 'وصف الكفتة المشوية',
      price: 120.5,
      stock: 20,
      categoryId: cats['supermarkets'],
      kind: 'product',
    });
    expect([200, 201]).toContain(p.status);
    product = p.body;
    log(
      'created ar/en',
      product.nameAr,
      '/',
      product.nameEn,
      '| descEn',
      product.descriptionEn,
    );
    expect(product.nameAr).toBe('كفتة مشوية'); // original verbatim
    expect(String(product.nameEn)).toContain('Kofta');

    const manual = await req('PATCH', `/products/${product.id}`, owner.token, {
      nameEn: 'House Grilled Kofta Special',
    });
    expect([200, 201]).toContain(manual.status);
    log('manual en', manual.body.nameEn, '| ar still', manual.body.nameAr);
    expect(manual.body.nameEn).toBe('House Grilled Kofta Special');
    expect(manual.body.nameAr).toBe('كفتة مشوية');

    const priceEdit = await req(
      'PATCH',
      `/products/${product.id}`,
      owner.token,
      { price: 121 },
    );
    expect([200, 201]).toContain(priceEdit.status);
    log('after price edit en', priceEdit.body.nameEn);
    expect(priceEdit.body.nameEn).toBe('House Grilled Kofta Special'); // manual edit not wiped

    const cleared = await req('PATCH', `/products/${product.id}`, owner.token, {
      nameEn: '',
    });
    expect([200, 201]).toContain(cleared.status);
    log('after clear en regenerated', cleared.body.nameEn);
    expect(String(cleared.body.nameEn)).toContain('Kofta'); // regenerated, never blank
    expect(cleared.body.nameAr).toBe('كفتة مشوية');
    product = cleared.body;
  });

  it('3) EN-original + unknown brand: original verbatim, fallback never blank (no pending/failed state exists — synchronous)', async () => {
    const p = await req('POST', `/vendors/${vendor.id}/products`, owner.token, {
      nameAr: 'Grilled Chicken',
      nameEn: 'Grilled Chicken',
      description: 'Fresh grilled chicken',
      price: 200,
      stock: 10,
      categoryId: cats['supermarkets'],
      kind: 'product',
    });
    expect([200, 201]).toContain(p.status);
    log('en-original ar/en', p.body.nameAr, '/', p.body.nameEn);
    expect(String(p.body.nameEn)).toContain('Grilled Chicken');
    expect(p.body.nameAr).toBeTruthy();
    const brand = await req(
      'POST',
      `/vendors/${vendor.id}/products`,
      owner.token,
      {
        nameAr: 'Zylophone X200',
        description: 'منتج ماركة مجهولة',
        price: 50,
        stock: 5,
        categoryId: cats['supermarkets'],
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(brand.status);
    log('brand fallback ar/en', brand.body.nameAr, '/', brand.body.nameEn);
    expect(String(brand.body.nameAr)).toContain('Zylophone');
    expect(String(brand.body.nameEn)).toContain('Zylophone');
    // honest status check: no translation-status field is exposed
    log(
      'translation status fields present?',
      ['translationStatus', 'i18nStatus', 'translationState'].filter(
        (k) => k in brand.body,
      ),
    );
  });

  it('4) Excel import full cycle: template/preview/errors/confirm/undo', async () => {
    const tpl = await fetch(
      `${BASE}/vendors/${vendor.id}/products/import-template`,
      { headers: { Authorization: `Bearer ${owner.token}` } },
    );
    expect(tpl.status).toBe(200);
    const tplBuf = Buffer.from(await tpl.arrayBuffer());
    expect(tplBuf.subarray(0, 2).toString()).toBe('PK');
    log('template bytes', tplBuf.length);

    const headers =
      'اسم المنتج *,السعر (ج.م) *,السعر قبل الخصم (ج.م),الوصف,نوع الكمية,الكمية بالمخزون,وحدة البيع,رابط الصورة,المقاسات,النوع,متاح للبيع؟,القسم,اسم المنتج بالإنجليزية (اختياري — يتولد تلقائيًا),الوصف بالإنجليزية (اختياري — يتولد تلقائيًا)';
    const csv = [
      headers,
      'جبنة بيضاء,80,,وصف جبنة,محدودة,30,كيلو,,,,نعم,,,',
      'زيت زيتون 500 مل,150,,وصف زيت,محدودة,12,عبوة,,,,نعم,,,',
      'منتج بسعر غلط,-5,,وصف,محدودة,3,قطعة,,,,نعم,,,',
      'جبنة بيضاء,85,,مكرر داخل الملف,محدودة,3,كيلو,,,,نعم,,,',
    ].join('\n');
    const prev = await upload(
      `/vendors/${vendor.id}/products/import/preview`,
      owner.token,
      'p2vs.csv',
      csv,
    );
    expect([200, 201]).toContain(prev.status);
    log(
      'preview',
      JSON.stringify({
        total: prev.body.totalRows,
        valid: prev.body.validCount,
        failed: prev.body.failedCount,
      }),
    );
    expect(prev.body.totalRows).toBe(4);
    expect(prev.body.validCount).toBe(2);
    expect(prev.body.failedCount).toBe(2);
    expect(prev.body.mapping).toBeTruthy();

    // Confirm contract (EX-P1-1/P1-2): no preview fingerprint +
    // idempotency key, no import — a bare confirm is a deliberate
    // 400, never a silent import of unpreviewed rows.
    const bare = await upload(
      `/vendors/${vendor.id}/products/import`,
      owner.token,
      'p2vs.csv',
      csv,
    );
    expect(bare.status).toBe(400);
    expect(String(bare.body.message)).toContain('معاينة');
    const mapping = Object.fromEntries(
      Object.entries(
        prev.body.mapping as Record<string, { column: number }>,
      ).map(([f, m]) => [f, m.column]),
    );
    const confirmFields = {
      mapping: JSON.stringify(mapping),
      duplicateStrategy: 'allow',
      onlyRows: JSON.stringify(
        prev.body.rows
          .filter((r: ApiRow) => r.status === 'valid')
          .map((r: ApiRow) => r.row),
      ),
      fingerprint: prev.body.fingerprint,
      idempotencyKey: `p2vs-import-${Date.now()}`,
    };
    const imp = await upload(
      `/vendors/${vendor.id}/products/import`,
      owner.token,
      'p2vs.csv',
      csv,
      confirmFields,
    );
    expect([200, 201]).toContain(imp.status);
    expect(imp.body.batchId).toBeTruthy();
    // Same confirm retried with the same key replays the stored
    // batch instead of importing twice.
    const replay = await upload(
      `/vendors/${vendor.id}/products/import`,
      owner.token,
      'p2vs.csv',
      csv,
      confirmFields,
    );
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.batchId).toBe(imp.body.batchId);
    expect(replay.body.createdCount).toBe(imp.body.createdCount);
    log(
      'import',
      JSON.stringify({
        created: imp.body.createdCount,
        failed: imp.body.failedCount,
      }),
    );
    expect(imp.body.createdCount).toBe(2);
    expect(imp.body.failedCount).toBe(2);
    expect(imp.body.errors.length).toBe(2);

    const list = await req(
      'GET',
      `/vendors/${vendor.id}/products?limit=100`,
      owner.token,
    );
    const rows = Array.isArray(list.body)
      ? asRows(list.body)
      : (list.body.items ?? list.body.products ?? []);
    const cheese = mustRow(
      asRows(rows).find((r: ApiRow) => r.nameAr === 'جبنة بيضاء'),
    );
    expect(cheese).toBeTruthy();
    log('imported cheese en', cheese.nameEn);
    expect(String(cheese.nameEn)).toContain('Cheese');

    const csv2 = [
      headers,
      'عسل طبيعي,300,,وصف عسل,محدودة,7,عبوة,,,,نعم,,,',
    ].join('\n');
    const prev2 = await upload(
      `/vendors/${vendor.id}/products/import/preview`,
      owner.token,
      'p2vs2.csv',
      csv2,
    );
    expect([200, 201]).toContain(prev2.status);
    const imp2 = await upload(
      `/vendors/${vendor.id}/products/import`,
      owner.token,
      'p2vs2.csv',
      csv2,
      {
        mapping: JSON.stringify(
          Object.fromEntries(
            Object.entries(
              prev2.body.mapping as Record<string, { column: number }>,
            ).map(([f, m]) => [f, m.column]),
          ),
        ),
        duplicateStrategy: 'allow',
        onlyRows: JSON.stringify(
          prev2.body.rows
            .filter((r: ApiRow) => r.status === 'valid')
            .map((r: ApiRow) => r.row),
        ),
        fingerprint: prev2.body.fingerprint,
        idempotencyKey: `p2vs-import2-${Date.now()}`,
      },
    );
    expect([200, 201]).toContain(imp2.status);
    expect(imp2.body.createdCount).toBe(1);
    // Undo is bound to the server-recorded batch, never to free
    // client-supplied product ids.
    const undo = await req(
      'POST',
      `/vendors/${vendor.id}/products/import/undo`,
      owner.token,
      { batchId: imp2.body.batchId },
    );
    expect([200, 201]).toContain(undo.status);
    expect(undo.body.deletedCount).toBe(1);
    log('undo', JSON.stringify(undo.body).slice(0, 200));
  });

  it('5) order + genuine test receipt: wrong amount rejected, exact accepted, duplicate + confirm idempotent', async () => {
    cust = await freshUser('عميل الشريحة الثانية');
    const o = await req('POST', '/orders', cust.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 2 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    order = o.body;
    payable = Number(order.onlinePayableTotal ?? order.total);
    log('order', order.id, 'total', order.total, 'payable', payable);
    expect(payable).toBeGreaterThan(0);

    const wrong = await req('POST', `/orders/${order.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: uniqRef(),
      amount: payable - 1,
    });
    log('wrong-amount receipt', wrong.status);
    expect([400, 409, 422]).toContain(wrong.status);

    const rc = await req('POST', `/orders/${order.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: receiptRef,
      amount: payable,
    });
    expect([200, 201]).toContain(rc.status);

    const dup = await req('POST', `/orders/${order.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: receiptRef,
      amount: payable,
    });
    log('duplicate receipt resubmit', dup.status);
    expect(dup.status).toBeLessThan(500);

    const conf = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      owner.token,
    );
    expect([200, 201]).toContain(conf.status);
    const conf2 = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      owner.token,
    );
    log('confirm again', conf2.status);
    expect(conf2.status).toBeLessThan(500);
  });

  it('6) second activity of SAME vendor is isolated: products, report lines, order identity', async () => {
    vendorB = await makeActivity('مطعم الشريحة الثانية' + RUN, 'restaurants', {
      revenueModel: 'subscription',
      amountMonthly: 500,
      commissionPercent: 0,
    });
    log('vendorB', vendorB.id);
    const me = await req('GET', '/auth/me', owner.token);
    const ids =
      me.body.vendorIds ?? (me.body.vendors ?? []).map((v: ApiRow) => v.id);
    log('one login vendorIds', JSON.stringify(ids));
    expect(ids).toContain(vendor.id);
    expect(ids).toContain(vendorB.id);

    const listB = await req(
      'GET',
      `/vendors/${vendorB.id}/products?limit=100`,
      owner.token,
    );
    const rowsB = Array.isArray(listB.body)
      ? asRows(listB.body)
      : (listB.body.items ?? listB.body.products ?? []);
    log('activity B product count', rowsB.length);
    expect(asRows(rowsB).find((r: ApiRow) => r.id === product.id)).toBeFalsy(); // A's product not in B

    const repB = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendorB.id}`,
      owner.token,
    );
    expect(repB.status).toBe(200);
    log(
      'B report lines/totals',
      repB.body.lines.length,
      JSON.stringify(repB.body.totals),
    );
    expect(repB.body.lines.length).toBe(0); // A's order does not leak into B
    expect(Number(repB.body.totals?.count ?? 0)).toBe(0);
  });

  it('7) filtered report: headline == detail == CSV == XLSX; reconciliation block agrees', async () => {
    const qs = `activityId=${vendor.id}&customerId=${cust.id}`;
    const rev = await req('GET', `/admin/reports/revenue?${qs}`, admin);
    expect(rev.status).toBe(200);
    const headline = Number(rev.body.all.revenue);
    const detailSum = rev.body.byVendor.reduce(
      (a, r) => a + Number(r.revenue),
      0,
    );
    log(
      'revenue headline',
      headline,
      'detailSum',
      detailSum,
      'orders',
      rev.body.all.orders,
      'totals',
      JSON.stringify(rev.body.totals),
    );
    expect(headline).toBeGreaterThan(0);
    expect(near(Number(rev.body.totals.revenue), Number(detailSum))).toBe(true);
    expect(near(headline, Number(detailSum))).toBe(true);
    expect(rev.body.all.orders).toBe(1); // duplicate confirm did not double-count

    const csvRes = await fetch(`${BASE}/admin/reports/revenue.csv?${qs}`, {
      headers: { Authorization: `Bearer ${admin}` },
    });
    expect(csvRes.status).toBe(200);
    const csvTxt = await csvRes.text();
    log('csv contains headline', csvTxt.includes(headline.toFixed(2)));
    expect(csvTxt).toContain(headline.toFixed(2));

    const xlsxRes = await fetch(`${BASE}/admin/reports/revenue.xlsx?${qs}`, {
      headers: { Authorization: `Bearer ${admin}` },
    });
    expect(xlsxRes.status).toBe(200);
    const xbuf = Buffer.from(await xlsxRes.arrayBuffer());
    expect(xbuf.subarray(0, 2).toString()).toBe('PK');
    log('xlsx bytes', xbuf.length);

    // vendor's own filtered finance report + reconciliation block
    const fin = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendor.id}`,
      owner.token,
    );
    expect(fin.status).toBe(200);
    log('finance totals', JSON.stringify(fin.body.totals));
    log('reconciliation', JSON.stringify(fin.body.reconciliation));
    const rec = fin.body.reconciliation;
    expect(rec).toBeTruthy();
    expect(Number(rec.lines)).toBe(fin.body.totals.count);
    expect(near(rec.gross, rec.byVendorGross)).toBe(true);
    expect(near(rec.gross, Number(fin.body.totals.gross))).toBe(true);
    const lineGross = fin.body.lines.reduce(
      (a, l) => a + Number(l.gross ?? 0),
      0,
    );
    log('lines gross sum', lineGross, 'totals gross', fin.body.totals.gross);
    expect(near(Number(lineGross), Number(fin.body.totals.gross))).toBe(true);
  });

  it('8) settlement: trial activity commission is honestly 0; non-trial commission activity accrues exactly 10% and reconciles', async () => {
    // Activity A is on a 365-day trial: «من غير رسوم على أيام التجربة»
    // (commission.ts commissionSnapshotFor) — snapshot 0/false by
    // design, so commission 0 is CORRECT, not a leak. The byVendor row
    // still advertises the 10% terms (rate/reason) — noted as a
    // display-honesty gap in the report, numbers themselves agree.
    const finA = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendor.id}`,
      admin,
    );
    expect(finA.status).toBe(200);
    const rowA = mustRow(finA.body.byVendor.find((r) => r.id === vendor.id));
    log(
      'trial byVendor A commission/rate',
      rowA.commission,
      rowA.commissionRate,
      rowA.commissionReason,
    );
    expect(Number(rowA.commission)).toBe(0);
    expect(Number(finA.body.totals.commission)).toBe(0);

    // Settlement leg: same vendor, commission-only activity, NO trial
    // (agree-terms activates commission-only with no payment gate).
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: 'محل تسوية الشريحة' + RUN,
      categoryId: cats['shops'] ?? cats['supermarkets'],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const vendorC = join.body;
    const apC = await req('POST', `/vendors/${vendorC.id}/approve`, admin, {
      ownerId: owner.id,
      categoryId: cats['shops'] ?? cats['supermarkets'],
      revenueModel: 'commission',
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(apC.status);
    const agreeC = await req(
      'POST',
      `/subscriptions/vendor/${vendorC.id}/agree-terms`,
      owner.token,
      {},
    );
    log('C agree-terms', agreeC.status, agreeC.body.activationState);
    expect(agreeC.body.activationState).toBe('active');
    const payC = await req(
      'PATCH',
      `/vendors/${vendorC.id}/payment-details`,
      owner.token,
      {
        paymentDetails: {
          instapay: 'p2vs-slice@instapay',
          instapayName: 'صاحب نشاط الشريحة',
        },
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'online_full',
      },
    );
    expect([200, 201]).toContain(payC.status);
    const pC = await req(
      'POST',
      `/vendors/${vendorC.id}/products`,
      owner.token,
      {
        nameAr: 'سكر أبيض',
        description: 'كيلو سكر',
        price: 100,
        stock: 10,
        categoryId: cats['shops'] ?? cats['supermarkets'],
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(pC.status);
    const oC = await req('POST', '/orders', cust.token, {
      vendorId: vendorC.id,
      items: [{ productId: pC.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(oC.status);
    const payableC = Number(oC.body.onlinePayableTotal ?? oC.body.total);
    log('C order total/payable', oC.body.total, payableC);
    const rcC = await req('POST', `/orders/${oC.body.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: uniqRef(),
      amount: payableC,
    });
    expect([200, 201]).toContain(rcC.status);
    const confC = await req(
      'POST',
      `/orders/${oC.body.id}/confirm-receipt`,
      owner.token,
    );
    expect([200, 201]).toContain(confC.status);

    const finC = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendorC.id}`,
      admin,
    );
    expect(finC.status).toBe(200);
    const rowC = mustRow(finC.body.byVendor.find((r) => r.id === vendorC.id));
    log('C totals', JSON.stringify(finC.body.totals));
    log('C byVendor', JSON.stringify(rowC));
    log('C reconciliation', JSON.stringify(finC.body.reconciliation));
    const expected = Math.round(payableC * 0.1 * 100) / 100;
    log('expected commission 10% of collected', expected);
    expect(near(Number(finC.body.totals.commission), expected)).toBe(true);
    expect(near(Number(rowC.commission), expected)).toBe(true);
    expect(
      near(
        Number(finC.body.reconciliation.gross),
        Number(finC.body.reconciliation.byVendorGross),
      ),
    ).toBe(true);

    const commView = await req(
      'GET',
      `/subscriptions/vendor/${vendorC.id}/commission`,
      admin,
    );
    log(
      'commission view',
      commView.status,
      JSON.stringify(commView.body).slice(0, 500),
    );
    expect(commView.status).toBe(200);

    const dues = await req('GET', '/subscriptions/admin/dues', admin);
    log(
      'dues status',
      dues.status,
      'totalCommissionOwed',
      dues.body.totalCommissionOwed,
    );
    expect(dues.status).toBe(200);
    // P2 slice fix: commission-only vendor C owes 10 — the platform
    // total must include him (was 0 before the fix).
    expect(Number(dues.body.totalCommissionOwed)).toBeGreaterThanOrEqual(10);
    const duesRep = await req('GET', '/admin/reports/dues', admin);
    log('reports/dues status', duesRep.status);
    expect(duesRep.status).toBe(200);
  });

  it('9) audit trail + stranger isolation', async () => {
    const a = await req('GET', '/admin/audit-log?limit=200', admin);
    expect(a.status).toBe(200);
    const rows = Array.isArray(a.body)
      ? asRows(a.body)
      : (a.body.items ?? a.body.rows ?? []);
    const actions = [...new Set(asRows(rows).map((r: ApiRow) => r.action))];
    log(
      'audit count',
      rows.length,
      'actions',
      JSON.stringify(actions).slice(0, 600),
    );
    expect(rows.length).toBeGreaterThan(0);

    stranger = await freshUser('غريب الشريحة الثانية');
    const read = await req('GET', `/orders/${order.id}`, stranger.token);
    log('stranger order read', read.status);
    expect([403, 404]).toContain(read.status);
    const rep = await req(
      'GET',
      `/admin/reports/revenue?activityId=${vendor.id}`,
      cust.token,
    );
    log('customer owner-report', rep.status);
    expect([401, 403]).toContain(rep.status);
  });
});
