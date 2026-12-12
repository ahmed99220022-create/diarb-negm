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
  const empty = { find: jest.fn(async () => []) };
  const svc = Object.create(FinanceService.prototype) as FinanceService;
  Object.assign(svc, {
    users: {
      findOne: jest.fn(async () => ({ id: 'owner-1', role: 'admin' })),
      find: jest.fn(async () => []),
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
    costs: { find: jest.fn(async () => costRows) },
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
    const dataRows = csv
      .split('\r\n')
      .filter((l) => l.includes('تكلفة تصدير'));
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
    expect(page2.items[page2.items.length - 1].label)
      .toBe(`تكلفة تصدير ${String(TOTAL).padStart(4, '0')}`);
  });
});
