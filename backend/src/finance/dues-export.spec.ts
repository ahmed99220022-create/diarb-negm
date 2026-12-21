// Dues (receivables) export — local synthetic only.
// Owner + permitted scoped export CSV/XLSX from the SAME filtered
// receivables() object the screen reads: headline = detail =
// export, no-match = zero, export gate separate from view
// (assertCanExport), sensitive details column owner/platform only,
// real .xlsx bytes via StreamableFile in the controller.
import { readFileSync } from 'fs';
import { join } from 'path';
import { FinanceService } from './finance.module';
import { reportCatalog } from './report-catalog';
import { parseXlsx } from '../catalog/product-excel';
import type { AuthedUser } from '../common';

const owner = { id: 'owner-1', role: 'admin' } as AuthedUser;
const vendorOwner = { id: 'vo1', role: 'vendor' } as AuthedUser;
const customer = { id: 'u1', role: 'customer' } as AuthedUser;

type Row = Record<string, unknown>;
type Where = Record<string, unknown> | Array<Record<string, unknown>>;
function matchWhere(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  if (Array.isArray(where)) return where.some((w) => matchWhere(row, w));
  return Object.entries(where).every(([k, v]) => {
    const op =
      v && typeof v === 'object'
        ? (v as {
            type?: unknown;
            _type?: unknown;
            value?: unknown;
            _value?: unknown;
          })
        : undefined;
    const type = op?.type ?? op?._type;
    const val = op?.value ?? op?._value;
    if (type === 'in') return (val as unknown[]).includes(row[k]);
    return row[k] === v;
  });
}
function repo(rows: Row[]) {
  return {
    find: jest.fn((q: { where?: Where } = {}) =>
      Promise.resolve(rows.filter((r) => matchWhere(r, q?.where))),
    ),
    findOne: jest.fn((q: { where?: Where } = {}) =>
      Promise.resolve(rows.find((r) => matchWhere(r, q?.where)) ?? null),
    ),
  };
}
const empty = repo([]);
const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';

function svc() {
  const s = Object.create(FinanceService.prototype) as FinanceService;
  Object.assign(s, {
    users: repo([
      { id: 'owner-1', role: 'admin', fullName: 'المالك' },
      { id: 'vo1', role: 'vendor', fullName: 'أحمد الشيف' },
      { id: 'vo2', role: 'vendor', fullName: 'سارة الملعب' },
      { id: 'u1', role: 'customer', fullName: 'عميل الاختبار' },
      { id: 'uc', role: 'courier', fullName: 'مندوب النور' },
    ]),
    config: {
      findOne: jest.fn(() => Promise.resolve({ value: { percent: 10 } })),
    },
    orders: repo([
      {
        id: 'o1',
        orderNumber: 'DN-1',
        vendorId: V1,
        userId: 'u1',
        total: 300,
        walletCreditApplied: 0,
        status: 'delivered',
        paymentStatus: 'pending_cod',
        paymentMethod: 'cash_on_delivery',
      },
    ]),
    orderItems: empty,
    bookings: repo([
      {
        id: 'b1',
        bookingNumber: 'BK-1',
        vendorId: V1,
        resourceId: null,
        userId: 'u1',
        totalPrice: 200,
        paidAmount: 50,
        date: '2026-12-20',
        status: 'confirmed',
        paymentStatus: 'partially_paid',
      },
    ]),
    resources: empty,
    products: empty,
    refunds: repo([
      {
        id: 'r1',
        requestNumber: 'RF-1',
        vendorId: V1,
        vendorName: 'مطعم الشيف',
        userId: 'u1',
        kind: 'order',
        orderNumber: 'DN-9',
        bookingNumber: null,
        amount: 80,
        status: 'pending',
        ruleLabelAr: null,
        proofImageUrl: null,
        proofNote: 'ملاحظة إثبات سرية',
        createdAt: new Date('2026-12-01T10:00:00+02:00'),
      },
    ]),
    receipts: empty,
    subPayments: empty,
    vendors: repo([
      {
        id: V1,
        nameAr: 'مطعم الشيف',
        nameEn: 'Chef',
        ownerId: 'vo1',
        categoryId: 'cat1',
        revenueModel: 'commission',
        status: 'approved',
      },
      {
        id: V2,
        nameAr: 'ملعب النجم',
        nameEn: 'Star Field',
        ownerId: 'vo2',
        categoryId: 'cat2',
        revenueModel: 'commission',
        status: 'approved',
      },
    ]),
    categories: repo([
      { id: 'cat1', slug: 'restaurants', nameAr: 'مطاعم' },
      { id: 'cat2', slug: 'sports', nameAr: 'ملاعب ورياضة' },
    ]),
    adPayments: empty,
    ads: empty,
    costs: empty,
    expenseCats: empty,
    companyPayments: empty,
    companies: repo([{ id: 'co1', name: 'شركة النور', vendorId: null }]),
    couriers: repo([
      {
        id: 'c1',
        userId: 'uc',
        companyId: 'co1',
        company: 'شركة النور',
        status: 'approved',
      },
    ]),
    deliveries: repo([
      {
        id: 'd1',
        orderId: 'o1',
        groupOrderIds: ['o1'],
        courierId: 'c1',
        status: 'delivered',
        deliveredAt: new Date('2026-12-10T10:00:00+02:00'),
      },
    ]),
    empCommRates: empty,
    subscriptions: empty,
    plans: empty,
    priceHistory: empty,
    settlements: repo([
      {
        id: 's1',
        vendorId: V2,
        status: 'review',
        net: 120,
        period: '2026-11',
        sales: 1000,
        refundsAmt: 0,
        createdAt: new Date('2026-12-05T10:00:00+02:00'),
      },
    ]),
    employees: empty,
    audit: empty,
    ds: {
      query: jest.fn(() => Promise.resolve([])),
      getRepository: jest.fn(() => repo([])),
    },
  });
  return s;
}

describe('dues export: headline = detail = export, same filters', () => {
  it('unfiltered: totals are the exact sum of detail items', async () => {
    const rep = await svc().receivables(owner);
    // due_to: installment 150 + COD 300; due_from: refund 80 + settlement 120
    expect(rep.totals).toEqual({
      dueToUs: 450,
      dueFromUs: 200,
      net: 250,
      countToUs: 2,
      countFromUs: 2,
    });
    expect(rep.dueToUs.items.reduce((a, i) => a + i.amount, 0)).toBe(450);
    expect(rep.dueFromUs.items.reduce((a, i) => a + i.amount, 0)).toBe(200);
    const csv = await svc().exportReceivablesCsv(owner);
    expect(csv).toContain('450.00');
    expect(csv).toContain('200.00');
    expect(csv).toContain('250.00');
  });

  it('kind filter narrows headline, detail and file together', async () => {
    const s = svc();
    const rep = await s.receivables(owner, { kind: 'installment' });
    expect(rep.totals).toEqual({
      dueToUs: 150,
      dueFromUs: 0,
      net: 150,
      countToUs: 1,
      countFromUs: 0,
    });
    const csv = await s.exportReceivablesCsv(owner, { kind: 'installment' });
    expect(csv).toContain('150.00');
    expect(csv).not.toContain('300.00');
    expect(csv).not.toContain('120.00');
  });

  it('no-match filter = zero headline, empty detail, zero file (never unfiltered)', async () => {
    const s = svc();
    const rep = await s.receivables(owner, { q: 'لا-يوجد-أبدًا-zzz' });
    expect(rep.totals).toEqual({
      dueToUs: 0,
      dueFromUs: 0,
      net: 0,
      countToUs: 0,
      countFromUs: 0,
    });
    expect(rep.dueToUs.items).toEqual([]);
    expect(rep.dueFromUs.items).toEqual([]);
    const csv = await s.exportReceivablesCsv(owner, { q: 'لا-يوجد-أبدًا-zzz' });
    expect(csv).toContain('0.00');
    expect(csv).not.toContain('450.00');
  });

  it('date/vendor/activity/customer/courier/company/category filters intersect', async () => {
    const s = svc();
    const byDate = await s.receivables(owner, {
      from: '2026-12-15',
      to: '2026-12-31',
    });
    expect(byDate.totals.dueToUs).toBe(150); // installment due 2026-12-20 only
    expect(byDate.totals.dueFromUs).toBe(0);
    const byVendorName = await s.receivables(owner, {
      vendorName: 'احمد',
    });
    expect(byVendorName.totals.dueToUs).toBe(450);
    expect(byVendorName.totals.dueFromUs).toBe(80); // settlement is V2
    const byActivity = await s.receivables(owner, { activity: 'ملعب' });
    expect(byActivity.totals).toEqual({
      dueToUs: 0,
      dueFromUs: 120,
      net: -120,
      countToUs: 0,
      countFromUs: 1,
    });
    const byCustomer = await s.receivables(owner, {
      customerName: 'عميل الاختبار',
    });
    expect(byCustomer.totals.dueToUs).toBe(150);
    expect(byCustomer.totals.dueFromUs).toBe(80);
    const byCourier = await s.receivables(owner, {
      courierName: 'مندوب النور',
    });
    expect(byCourier.totals.dueToUs).toBe(300);
    const byCompany = await s.receivables(owner, {
      companyName: 'شركة النور',
    });
    expect(byCompany.totals.dueToUs).toBe(300);
    const freelance = await s.receivables(owner, { companyName: 'حر' });
    expect(freelance.totals.dueToUs).toBe(0);
    const byCategory = await s.receivables(owner, { category: 'sports' });
    expect(byCategory.totals.dueFromUs).toBe(120);
    const byVendorId = await s.receivables(owner, {
      vendorId: 'no-such-vendor',
    });
    expect(byVendorId.totals.net).toBe(0);
    expect(byVendorId.totals.countToUs + byVendorId.totals.countFromUs).toBe(0);
    // Dues items carry a due DATE, no clock time: a time filter is
    // an explicit zero, never silently ignored.
    const byTime = await s.receivables(owner, {
      timeFrom: '09:00',
      timeTo: '17:00',
    });
    expect(byTime.totals.net).toBe(0);
  });

  it('invalid kind/side/status/date = 400, never ignored', async () => {
    const s = svc();
    await expect(s.receivables(owner, { kind: 'bogus' })).rejects.toThrow();
    await expect(s.receivables(owner, { side: 'bogus' })).rejects.toThrow();
    await expect(s.receivables(owner, { status: 'bogus' })).rejects.toThrow();
    await expect(
      s.receivables(owner, { from: '2026-02-30' }),
    ).rejects.toThrow();
    await expect(
      s.exportReceivablesCsv(owner, { kind: 'bogus' }),
    ).rejects.toThrow();
  });
});

describe('dues export: sensitive gate separate from view', () => {
  it('owner export carries the sensitive details column', async () => {
    const csv = await svc().exportReceivablesCsv(owner);
    expect(csv).toContain('تفاصيل حساسة');
    expect(csv).toContain('ملاحظة إثبات سرية');
  });

  it('permitted scoped: activity owner exports ONLY his scope, no sensitive column', async () => {
    const s = svc();
    const rep = await s.receivables(vendorOwner);
    expect(rep.totals.dueToUs).toBe(450);
    expect(rep.totals.dueFromUs).toBe(80); // V2 settlement never leaks
    const csv = await s.exportReceivablesCsv(vendorOwner);
    expect(csv).toContain('450.00');
    expect(csv).not.toContain('120.00');
    expect(csv).not.toContain('ملاحظة إثبات سرية');
    expect(csv).toContain('أعمدة مستبعدة');
  });

  it('customer may view his dues but may NOT export (separate gate)', async () => {
    const s = svc();
    const rep = await s.receivables(customer);
    expect(rep.totals.dueFromUs).toBe(80);
    await expect(s.exportReceivablesCsv(customer)).rejects.toThrow(
      /حساسة منفصلة/,
    );
    await expect(s.exportReceivablesXlsx(customer)).rejects.toThrow(
      /حساسة منفصلة/,
    );
  });

  it('catalog: dues export promised only to owner/platform/activity-owner', () => {
    const byId = (c: Parameters<typeof reportCatalog>[0]) =>
      Object.fromEntries(reportCatalog(c).map((e) => [e.id, e]));
    const own = byId({
      scopeKind: 'all',
      permissions: ['*'],
      scopeVendorId: null,
      isAdmin: true,
    });
    expect(own.receivables.exportPath).toBe('/finance/export/receivables.csv');
    expect(own.receivables.exportXlsxPath).toBe(
      '/finance/export/receivables.xlsx',
    );
    expect(own.receivables.exportAllowed).toBe(true);
    const cust = byId({
      scopeKind: 'customer',
      permissions: [],
      scopeVendorId: null,
      isAdmin: false,
    });
    expect(cust.receivables.allowed).toBe(true);
    expect(cust.receivables.exportAllowed).toBe(false);
    const scoped = byId({
      scopeKind: 'vendor',
      permissions: ['budget.view'],
      scopeVendorId: 'v1',
      isAdmin: false,
    });
    expect(scoped.receivables.exportAllowed).toBe(false);
    const vend = byId({
      scopeKind: 'vendor',
      permissions: [],
      scopeVendorId: null,
      isAdmin: false,
      // adv5: finance passes ownership of every scoped vendor;
      // team-only scope (owns=false) must not export.
      ownsAllScopedVendors: true,
    });
    expect(vend.receivables.exportAllowed).toBe(true);
  });
});

describe('dues export: real xlsx + wiring', () => {
  it('xlsx is a real zip whose totals equal the CSV/screen totals', async () => {
    const s = svc();
    const buf = await s.exportReceivablesXlsx(owner, {
      kind: 'delivery_company',
    });
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    const grid = parseXlsx(buf);
    const flat = grid.flat().join('|');
    expect(flat).toContain('300');
    expect(flat).not.toContain('450');
    const csv = await s.exportReceivablesCsv(owner, {
      kind: 'delivery_company',
    });
    expect(csv).toContain('300.00');
  });

  it('controller: StreamableFile xlsx, same query on screen + exports; frontend same QS', () => {
    const mod = readFileSync(join(__dirname, 'finance.module.ts'), 'utf8');
    expect(mod).toContain("@Get('export/receivables.csv')");
    expect(mod).toContain("@Get('export/receivables.xlsx')");
    expect(mod).toMatch(
      /exportReceivablesXlsx\(\s*@CurrentUser\(\) u: AuthedUser,\s*@Query\(\) q: Record<string, string>,\s*\) \{\s*\/\/ StreamableFile[^\n]*\n\s*return new StreamableFile\(await this\.svc\.exportReceivablesXlsx\(u, q \?\? \{\}\)\);/,
    );
    expect(mod).toContain('return this.svc.receivables(u, q ?? {});');
    const fe = readFileSync(
      join(__dirname, '..', '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    expect(fe).toContain("apiGet('/finance/receivables' + wrcQS())");
    expect(fe).toContain("'/finance/export/receivables.' + ext + wrcQS()");
  });
});
