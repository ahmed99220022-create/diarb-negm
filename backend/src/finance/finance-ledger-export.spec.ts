// F32 (export-ledger): تصدير دفتر العمليات CSV كان مقطوعًا صامتًا
// عند 500 حركة — exportLedger كان ينادي ledger() بلا limit فيرث
// سقف الصفحة (500) ويتجاهل total/truncated، فالحركات الأقدم
// تختفي من الملف وإجمالياته بلا أي أثر. التصدير يجب أن يحمل
// كل حركات الفترة، بينما تبقى GET /finance/ledger مصفّحة كما هي.
// اختبار وحدة بمستودعات وهمية — بلا قاعدة بيانات: 650 تكلفة
// (صفوف kind 'cost' للمالك) تكفي لتجاوز سقف الصفحة.
import { FinanceService } from './finance.module';
import type { AuthedUser } from '../common';

const TOTAL = 650;

function makeService() {
  // تواريخ تنازلية: cost-0001 الأحدث وcost-0650 الأقدم — الأقدم
  // هو أول ما كان يختفي مع الاقتطاع عند 500.
  const base = Date.UTC(2026, 11, 9);
  const costRows = Array.from({ length: TOTAL }, (_, i) => ({
    id: `cost-${String(i + 1).padStart(4, '0')}`,
    date: new Date(base - i * 86_400_000).toISOString().slice(0, 10),
    label: `تكلفة تصدير ${String(i + 1).padStart(4, '0')}`,
    amount: 1,
    categoryId: null,
    createdById: null,
  }));
  const empty = { find: jest.fn(() => Promise.resolve([])) };
  const svc = Object.create(FinanceService.prototype) as FinanceService;
  Object.assign(svc, {
    users: {
      findOne: jest.fn(() => Promise.resolve({ id: 'owner-1', role: 'admin' })),
      find: jest.fn(() => Promise.resolve([])),
    },
    receipts: empty,
    orders: empty,
    bookings: empty,
    subPayments: empty,
    vendors: empty,
    adPayments: empty,
    ads: empty,
    refunds: empty,
    deliveries: empty,
    costs: { find: jest.fn(() => Promise.resolve(costRows)) },
    expenseCats: empty,
    companyPayments: empty,
    companies: empty,
  });
  return svc;
}

const owner = { id: 'owner-1', role: 'admin' } as AuthedUser;

describe('exportLedger — لا اقتطاع صامت عند 500 (F32)', () => {
  it('يصدّر كل الحركات فوق سقف الصفحة، بما فيها الأقدم، وبإجمالي كامل', async () => {
    const svc = makeService();
    const csv = await svc.exportLedger(owner, {});
    const dataRows = csv.split('\r\n').filter((l) => l.includes('تكلفة تصدير'));
    expect(dataRows).toHaveLength(TOTAL);
    expect(csv).toContain('تكلفة تصدير 0001');
    // الأقدم (بعد أول 500) — كان يختفي قبل الإصلاح.
    expect(csv).toContain('تكلفة تصدير 0501');
    expect(csv).toContain(`تكلفة تصدير ${String(TOTAL).padStart(4, '0')}`);
    // إجمالي الخارج من كل الصفوف، لا من أول 500 فقط.
    expect(csv).toContain(`إجمالي الخارج (ج.م),${TOTAL}.00`);
    // Negative net stays a numeric cell (no formula-guard apostrophe:
    // pure numeric strings are amounts, not formulas — integration fix).
    expect(csv).toContain(`الصافي — داخل ناقص خارج (ج.م),-${TOTAL}.00`);
  });

  it('GET /finance/ledger تبقى مصفّحة: 500 للصفحة + total/truncated + الصفحة التالية', async () => {
    const svc = makeService();
    const page1 = await svc.ledger(owner, {});
    expect(page1.items).toHaveLength(500);
    expect(page1.total).toBe(TOTAL);
    expect(page1.truncated).toBe(true);
    const page2 = await svc.ledger(owner, { limit: '500', offset: '500' });
    expect(page2.items).toHaveLength(TOTAL - 500);
    expect(page2.total).toBe(TOTAL);
    expect(page2.truncated).toBe(false);
    expect(page2.items[page2.items.length - 1].label).toBe(
      `تكلفة تصدير ${String(TOTAL).padStart(4, '0')}`,
    );
  });
});

// بوابة تصدير التقرير (ADM-016 مصحَّحة 2026-12-15): النطاق الذاتي
// (عميل/موظف بلا ميزانية/مندوب) يصدّر نطاقه بلا أعمدة حساسة،
// وصاحب النشاط يصدّر أنشطته، والمخوَّل فريقًا payments.view
// لا يصدّر مال النشاط، ونطاق المنصة وحده يحمل هاتف العميل.
describe('assertCanExport via exportReport — نطاق التصدير', () => {
  const PHONE = '01000000997';
  const rep = {
    from: '2026-12-01',
    to: '2026-12-15',
    scope: 'x',
    person: null,
    lines: [
      {
        kind: 'order',
        no: 'DN-1',
        date: '2026-12-08',
        time: '10:00',
        item: 'فراخ',
        vendorName: 'مطعم الشيف',
        customerName: 'عميل',
        customerPhone: PHONE,
        quantity: 1,
        itemsAmount: 100,
        deliveryFee: 10,
        amount: 110,
        paymentMethod: 'cash',
        status: 'مؤكد',
        bucket: 'sold',
        paid: 110,
        supplied: 110,
        hold: 0,
        refunded: 0,
        commission: 10,
        gross: 110,
        netSales: 100,
      },
    ],
    totals: {
      count: 1,
      soldCount: 1,
      pendingCount: 0,
      refundedCount: 0,
      paid: 110,
      supplied: 110,
      hold: 0,
      refunded: 0,
      gross: 110,
      commission: 10,
      subscription: 0,
      adRevenue: 0,
      costs: 0,
      employeeCommission: 0,
      profit: 10,
      profitFormula: 'x',
    },
    byVendor: [],
    byCustomer: [],
    daily: [],
    approvals: [],
  };
  function gateService(scope: unknown, ownedIds: string[]) {
    const svc = Object.create(FinanceService.prototype) as FinanceService;
    Object.assign(svc, {
      vendors: {
        find: jest.fn(() => Promise.resolve(ownedIds.map((id) => ({ id })))),
      },
    });
    const internals = svc as unknown as {
      resolveScope: () => Promise<unknown>;
      report: () => Promise<typeof rep>;
    };
    internals.resolveScope = jest.fn(() => Promise.resolve(scope));
    internals.report = jest.fn(() => Promise.resolve(rep));
    return svc;
  }
  const u = { id: 'u-1', role: 'customer' } as AuthedUser;
  const scope = (kind: string, vendorIds: string[] | null = null) => ({
    kind,
    vendorIds,
    customerId: kind === 'customer' ? 'u-1' : null,
    courierId: kind === 'courier' ? 'c-1' : null,
    isOwnerLike: kind === 'all',
  });

  it('عميل/موظف بنطاقه الذاتي ومندوب: 200 بلا هاتف عميل', async () => {
    for (const kind of ['customer', 'courier']) {
      const csv = await gateService(scope(kind), []).exportReport(u, {});
      expect(csv).toContain('DN-1');
      expect(csv).not.toContain(PHONE);
    }
  });

  it('نطاق المنصة الكامل: يصدّر بالأعمدة الحساسة', async () => {
    const csv = await gateService(scope('all'), []).exportReport(u, {});
    expect(csv).toContain(PHONE);
  });

  it('صاحب النشاط: أنشطته فقط، بلا هاتف عميل', async () => {
    const csv = await gateService(scope('vendor', ['v1', 'v2']), [
      'v1',
      'v2',
    ]).exportReport(u, {});
    expect(csv).toContain('DN-1');
    expect(csv).not.toContain(PHONE);
  });

  it('مخوَّل فريقًا payments.view (لا يملك النشاط): 403', async () => {
    await expect(
      gateService(scope('vendor', ['v1']), []).exportReport(u, {}),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('موظف منصة مقيّد منحته المنصة admin.reports: يصدّر نطاقه المقيد بلا هاتف، وغيره 403', async () => {
    const scoped = { ...scope('vendor', ['v1']), scopedReportsDelegate: true };
    const csv = await gateService(scoped, []).exportReport(u, {});
    expect(csv).toContain('DN-1');
    expect(csv).not.toContain(PHONE);
    await expect(
      gateService(scoped, []).exportReport(u, {
        personType: 'vendor',
        personId: 'v2',
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('يملك نشاطًا وعضو فريق عند آخر: بلا تضييق 403، وبالتضييق لنشاطه 200، ولنشاط غيره 403', async () => {
    const svc = () => gateService(scope('vendor', ['v1', 'v2']), ['v1']);
    await expect(svc().exportReport(u, {})).rejects.toMatchObject({
      status: 403,
    });
    const csv = await svc().exportReport(u, {
      personType: 'vendor',
      personId: 'v1',
    });
    expect(csv).toContain('DN-1');
    await expect(
      svc().exportReport(u, { personType: 'vendor', personId: 'v2' }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
