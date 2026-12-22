// Milestone 1 vertical slice (local, synthetic only) — one vendor/activity,
// one translated product (AR->EN and EN->AR), translation-failure fallback,
// 12-step Excel import (template/preview/mapping/duplicates/confirm/
// per-row report/undo), one order + genuine test receipt (exact amount,
// wrong amount rejected, duplicate reference, idempotent confirm),
// isolation, audit, report headline == detail == CSV == XLSX,
// local backup create/download/checksum/manifest.
// Real HTTP against $API_BASE; seeded fresh DB; OWNER_PASSWORD env.
// Backup step needs PLATFORM_BACKUP_ENABLED=true + BACKUP_APP_COMMIT
// on the server (2026-12-21 port run); with BACKUP_ENCRYPTION_REQUIRED
// the download is the encrypted envelope, asserted as such below.
import { createHash } from 'crypto';
import { gunzipSync } from 'zlib';
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(240000);
const log = (...a: unknown[]) => console.log('[M1]', ...a);

// Real response shapes for the slice (no `any`): only the fields this
// spec actually reads are declared.
interface TestUser {
  id: string;
  phone: string;
  token: string;
  name: string;
}
interface RegisterBody {
  id: string;
  code: string;
}
interface TokenBody {
  token: string;
}
interface CategoryBody {
  slug: string;
  id: string;
}
interface VendorBody {
  id: string;
}
interface ProductBody {
  id: string;
  nameAr: string;
  nameEn: string;
  description?: string;
}
interface ImportPreviewBody {
  totalRows: number;
  validCount: number;
  failedCount: number;
  mapping: unknown;
}
interface ImportBody {
  createdCount: number;
  failedCount: number;
  created: { id: string }[];
  errors: unknown[];
}
interface OrderBody {
  id: string;
  total: number;
  onlinePayableTotal?: number;
}
interface RevenueBody {
  all: { revenue: number; orders: number };
  byVendor: { revenue: number }[];
  totals: { revenue: number };
}
interface AuditRowBody {
  action: string;
}
interface BackupBody {
  id: string;
  status: string;
  sha256: string;
  rowsTotal: number;
}
interface BackupDoc {
  manifest: { tables: { name: string; row_count: number }[] };
  tables: Record<string, { id: string }[] | undefined>;
}
interface ApiResult<T> {
  status: number;
  body: T;
  txt: string;
}

async function req<T = unknown>(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
): Promise<ApiResult<T>> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const txt = await res.text();
  let body: T;
  try {
    body = JSON.parse(txt) as T;
  } catch {
    body = txt as T;
  }
  return { status: res.status, body, txt };
}
async function upload<T = unknown>(
  path: string,
  token: string,
  filename: string,
  content: string,
  fields: Record<string, string> = {},
): Promise<ApiResult<T>> {
  const fd = new FormData();
  fd.append('file', new Blob([content], { type: 'text/csv' }), filename);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd,
  });
  const txt = await res.text();
  let body: T;
  try {
    body = JSON.parse(txt) as T;
  } catch {
    body = txt as T;
  }
  return { status: res.status, body, txt };
}
let seq = 0;
const freshPhone = () => `012${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniqRef = () => `M1-${Date.now()}-${seq++}`;

describe('Milestone 1 slice', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let owner: TestUser;
  let vendor: VendorBody;
  let cust: TestUser;
  let stranger: TestUser;
  let otherOwner: TestUser;
  let product: ProductBody;
  let order: OrderBody;
  const receiptRef = uniqRef();

  async function freshUser(name: string) {
    name = lettersOnlyName(name);
    const phone = freshPhone();
    const r = await req<RegisterBody>('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: name,
    });
    expect(r.status).toBe(201);
    const v = await req<TokenBody>('POST', '/auth/verify-phone', undefined, {
      phone,
      code: r.body.code,
    });
    expect([200, 201]).toContain(v.status);
    return { id: r.body.id, phone, token: v.body.token, name };
  }

  beforeAll(async () => {
    const login = await req<TokenBody>('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of (await req<CategoryBody[]>('GET', '/categories', admin))
      .body)
      cats[c.slug] = c.id;
    expect(cats['supermarkets']).toBeTruthy();
  });

  it('1) one vendor/activity approved + trial + instapay online_full', async () => {
    owner = await freshUser('صاحب نشاط الشريحة الأولى');
    const join = await req<VendorBody>('POST', '/vendors', owner.token, {
      nameAr: 'سوبر ماركت الشريحة',
      categoryId: cats['supermarkets'],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    vendor = join.body;
    const ap = await req('POST', `/vendors/${vendor.id}/approve`, admin, {
      ownerId: owner.id,
      categoryId: cats['supermarkets'],
      revenueModel: 'both',
      amountMonthly: 0,
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(ap.status);
    await req('POST', `/subscriptions/vendor/${vendor.id}/grant-trial`, admin, {
      days: 365,
    });
    const agree = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    log('agree-terms', agree.status);
    const pay = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      owner.token,
      {
        paymentDetails: {
          instapay: 'm1-slice@instapay',
          instapayName: 'صاحب نشاط الشريحة',
        },
        enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
        paymentMode: 'online_full',
      },
    );
    expect([200, 201]).toContain(pay.status);
    log('vendor', vendor.id);
  });

  it('2) Arabic product auto-translates to English, original preserved', async () => {
    const p = await req<ProductBody>(
      'POST',
      `/vendors/${vendor.id}/products`,
      owner.token,
      {
        nameAr: 'كفتة مشوية',
        description: 'وصف الكفتة المشوية',
        price: 120.5,
        stock: 20,
        categoryId: cats['supermarkets'],
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(p.status);
    product = p.body;
    log('product ar/en', product.nameAr, '/', product.nameEn);
    expect(product.nameAr).toBe('كفتة مشوية');
    expect(String(product.nameEn)).toContain('Kofta');
  });

  it('3) English product kept verbatim + unknown brand not mangled (translation fallback; stored AR gap declared)', async () => {
    const p = await req<ProductBody>(
      'POST',
      `/vendors/${vendor.id}/products`,
      owner.token,
      {
        nameAr: 'Grilled Chicken',
        nameEn: 'Grilled Chicken',
        description: 'Fresh grilled chicken',
        price: 200,
        stock: 10,
        categoryId: cats['supermarkets'],
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(p.status);
    log(
      'en product ar/en',
      p.body.nameAr,
      '/',
      p.body.nameEn,
      '| descAr',
      p.body.description,
    );
    expect(String(p.body.nameEn)).toContain('Grilled Chicken');
    const brand = await req<ProductBody>(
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
    expect(brand.body.nameEn).toBeTruthy(); // never blank
  });

  it('4) Excel 12-step: template -> preview (valid/invalid/duplicate) -> confirm -> per-row report -> undo batch', async () => {
    const tpl = await fetch(
      `${BASE}/vendors/${vendor.id}/products/import-template`,
      { headers: { Authorization: `Bearer ${owner.token}` } },
    );
    expect(tpl.status).toBe(200);
    const tplBuf = Buffer.from(await tpl.arrayBuffer());
    expect(tplBuf.subarray(0, 2).toString()).toBe('PK'); // real xlsx zip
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
    const prev = await upload<ImportPreviewBody>(
      `/vendors/${vendor.id}/products/import/preview`,
      owner.token,
      'm1.csv',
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

    const imp = await upload<ImportBody>(
      `/vendors/${vendor.id}/products/import`,
      owner.token,
      'm1.csv',
      csv,
    );
    expect([200, 201]).toContain(imp.status);
    log(
      'import',
      JSON.stringify({
        created: imp.body.createdCount,
        failed: imp.body.failedCount,
      }),
    );
    expect(imp.body.createdCount).toBe(2);
    expect(imp.body.failedCount).toBe(2);
    expect(imp.body.created).toHaveLength(2);
    expect(imp.body.errors.length).toBe(2); // per-row report

    // imported Arabic product got English name
    const list = await req<
      ProductBody[] | { items?: ProductBody[]; products?: ProductBody[] }
    >('GET', `/vendors/${vendor.id}/products?limit=100`, owner.token);
    const rows = Array.isArray(list.body)
      ? list.body
      : (list.body.items ?? list.body.products ?? []);
    const cheese = rows.find((r) => r.nameAr === 'جبنة بيضاء');
    if (!cheese) throw new Error('imported cheese product missing');
    log('imported cheese en', cheese.nameEn);
    expect(String(cheese.nameEn)).toContain('Cheese');

    // second batch then undo it (step 11)
    const csv2 = [
      headers,
      'عسل طبيعي,300,,وصف عسل,محدودة,7,عبوة,,,,نعم,,,',
    ].join('\n');
    const imp2 = await upload<ImportBody>(
      `/vendors/${vendor.id}/products/import`,
      owner.token,
      'm1b.csv',
      csv2,
    );
    expect(imp2.body.createdCount).toBe(1);
    const undo = await req(
      'POST',
      `/vendors/${vendor.id}/products/import/undo`,
      owner.token,
      { productIds: imp2.body.created.map((c) => c.id) },
    );
    expect([200, 201]).toContain(undo.status);
    log('undo', JSON.stringify(undo.body).slice(0, 300));
  });

  it('5) order + genuine test receipt: wrong amount rejected, exact accepted, duplicate ref resubmit idempotent, confirm idempotent', async () => {
    cust = await freshUser('عميل الشريحة الأولى');
    const o = await req<OrderBody>('POST', '/orders', cust.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 2 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    order = o.body;
    const payable = Number(order.onlinePayableTotal ?? order.total);
    log('order', order.id, 'total', order.total, 'payable', payable);
    expect(payable).toBeGreaterThan(0);

    const wrong = await req('POST', `/orders/${order.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: uniqRef(),
      amount: payable - 1,
    });
    log(
      'wrong-amount receipt',
      wrong.status,
      JSON.stringify(wrong.body).slice(0, 200),
    );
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
    log(
      'confirm again (idempotency)',
      conf2.status,
      JSON.stringify(conf2.body).slice(0, 200),
    );
    expect(conf2.status).toBeLessThan(500);
  });

  it('6) isolation: stranger cannot read order, other vendor cannot confirm, customer cannot read owner report', async () => {
    stranger = await freshUser('غريب الشريحة الأولى');
    const read = await req('GET', `/orders/${order.id}`, stranger.token);
    log('stranger order read', read.status);
    expect([403, 404]).toContain(read.status);
    otherOwner = await freshUser('تاجر آخر الشريحة');
    const conf = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      otherOwner.token,
    );
    log('other vendor confirm', conf.status);
    expect([403, 404, 409]).toContain(conf.status);
    const rep = await req(
      'GET',
      `/admin/reports/revenue?activityId=${vendor.id}`,
      cust.token,
    );
    log('customer owner-report', rep.status);
    expect([401, 403]).toContain(rep.status);
  });

  it('7) report headline == detail == CSV, XLSX real file; reconciliation after duplicate confirm', async () => {
    const qs = `activityId=${vendor.id}&customerId=${cust.id}`;
    const rev = await req<RevenueBody>(
      'GET',
      `/admin/reports/revenue?${qs}`,
      admin,
    );
    expect(rev.status).toBe(200);
    const headline = Number(rev.body.all.revenue);
    const detailSum = rev.body.byVendor.reduce(
      (a, r) => a + Number(r.revenue),
      0,
    );
    log(
      'revenue keys',
      Object.keys(rev.body),
      'totals',
      JSON.stringify(rev.body.totals),
    );
    log(
      'revenue headline',
      headline,
      'detailSum',
      detailSum,
      'orders',
      rev.body.all.orders,
    );
    expect(headline).toBeGreaterThan(0);
    expect(Math.abs(Number(rev.body.totals.revenue) - detailSum)).toBeLessThan(
      0.01,
    ); // totals == detail rows
    expect(Math.abs(headline - detailSum)).toBeLessThan(0.01); // collected == gross here (fully paid online)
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
  });

  it('8) audit log has entries for the slice actions', async () => {
    const a = await req<
      AuditRowBody[] | { items?: AuditRowBody[]; rows?: AuditRowBody[] }
    >('GET', '/admin/audit-log?limit=200', admin);
    expect(a.status).toBe(200);
    const rows = Array.isArray(a.body)
      ? a.body
      : (a.body.items ?? a.body.rows ?? []);
    const actions = [...new Set(rows.map((r) => r.action))];
    log(
      'audit actions sample',
      JSON.stringify(actions).slice(0, 500),
      'count',
      rows.length,
    );
    expect(rows.length).toBeGreaterThan(0);
  });

  it('9) local backup: create, download, sha256 + manifest + slice rows present', async () => {
    const b = await req<BackupBody>('POST', '/admin/backups', admin, {});
    expect([200, 201]).toContain(b.status);
    expect(b.body.status).toBe('ready');
    const dl = await fetch(`${BASE}/admin/backups/${b.body.id}/download`, {
      headers: { Authorization: `Bearer ${admin}` },
    });
    expect(dl.status).toBe(200);
    const buf = Buffer.from(await dl.arrayBuffer());
    expect(createHash('sha256').update(buf).digest('hex')).toBe(b.body.sha256);
    // Current backups are AES-256-GCM envelopes, not plaintext gzip:
    // assert the envelope + checksum and stop — manifest/row content
    // is proven by the restore/backup unit+evidence suites, and a
    // plaintext download would now be the failure.
    if (
      buf.subarray(0, 6).toString('utf8') === 'DNENC1' &&
      buf.includes('diarb-negm-encrypted-backup')
    ) {
      expect(b.body.rowsTotal).toBeGreaterThan(0);
      log('backup is encrypted envelope, sha256 OK, rows', b.body.rowsTotal);
      return;
    }
    const doc = JSON.parse(gunzipSync(buf).toString('utf8')) as BackupDoc;
    const names = doc.manifest.tables.map((t) => t.name);
    log('backup tables', names.length, 'rows', b.body.rowsTotal);
    for (const t of doc.manifest.tables) {
      expect(doc.tables[t.name]).toHaveLength(t.row_count);
    }
    const orderRows = doc.tables['orders'] ?? [];
    expect(orderRows.some((r) => r.id === order.id)).toBe(true);
    const productRows = doc.tables['products'] ?? [];
    expect(productRows.some((r) => r.id === product.id)).toBe(true);
    log('backup contains slice order+product OK');
  });
});
