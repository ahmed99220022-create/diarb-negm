// R4-D423 دلتا (مراجعة round4/review-timezone.md) — مانع واحد:
//  1) فشل منتصف التسوية لا يُعوَّض: اختصار anyExisting كان يعلّم
//     الفترة ويسكت لو وُجد كشف واحد، فباقي التجار ما ياخدوش كشف
//     الفترة أبدًا. دلوقتي علامة أقدم من الفترة السابقة = الحلقة
//     كلها تُستأنف، الموجود يُتخطى بالفحص الفريد (vendorId, period)
//     والعلامة تُكتب بعد اكتمال الفترة بس.
//  2) أول نشر منتصف الشهر بلا علامة: كان يعوّض فورًا فيوسّم كسب
//     الشهر الحالي بالفترة السابقة ويبدأ ساعة تصعيد قبل الاستحقاق.
//     دلوقتي أول تشغيل بلا علامة يهيّئها = الفترة السابقة ويتخطى.
// كلها بمستودعات وهمية في الذاكرة — بلا قاعدة بيانات.
import { PeopleService } from './people/people.module';

type VendorRow = {
  id: string; ownerId: string; nameAr: string;
  revenueModel: string; status: string;
};

function makeSvc(opts: {
  vendors: VendorRow[];
  owed: Record<string, number>;
  marker?: string | null;
  statements?: any[];
}) {
  const statements: any[] = opts.statements ?? [];
  const configStore = new Map<string, any>();
  if (opts.marker) {
    configStore.set(PeopleService.COMMISSION_SETTLEMENT_PERIOD_KEY, {
      key: PeopleService.COMMISSION_SETTLEMENT_PERIOD_KEY,
      value: { period: opts.marker },
    });
  }
  const state = {
    statements,
    configStore,
    failNextConfigSave: false,
    failConfigRead: false,
    marker: () => configStore.get(
      PeopleService.COMMISSION_SETTLEMENT_PERIOD_KEY)?.value?.period ?? null,
  };
  const commissionStatements = {
    find: jest.fn(async (q: any) => statements.filter((s) => {
      const w = q?.where ?? {};
      if (w.vendorId && s.vendorId !== w.vendorId) return false;
      // status: In(['pending','partial']) — كائن FindOperator
      const statuses = w.status?._value ?? w.status?.value;
      if (Array.isArray(statuses) && !statuses.includes(s.status)) return false;
      return true;
    })),
    findOne: jest.fn(async ({ where }: any) => statements.find((s) =>
      (where.vendorId === undefined || s.vendorId === where.vendorId)
      && (where.period === undefined || s.period === where.period)) ?? null),
    create: (x: any) => ({ id: `st-${statements.length + 1}-${x.vendorId}`, paidAmount: 0, status: 'pending', ...x }),
    save: jest.fn(async (x: any) => {
      // قيد (vendorId, period) الفريد زي القاعدة الحقيقية.
      if (statements.some((s) => s.vendorId === x.vendorId && s.period === x.period)) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      statements.push(x);
      return x;
    }),
  };
  const config = {
    findOne: jest.fn(async ({ where }: any) => {
      if (state.failConfigRead) throw new Error('config read failed');
      return configStore.get(where.key) ?? null;
    }),
    create: (x: any) => ({ ...x }),
    save: jest.fn(async (row: any) => {
      if (state.failNextConfigSave) {
        state.failNextConfigSave = false;
        throw new Error('config save failed');
      }
      configStore.set(row.key, row);
      return row;
    }),
  };
  const svc = Object.create(PeopleService.prototype) as PeopleService;
  Object.assign(svc, {
    vendors: { find: jest.fn(async () => opts.vendors) },
    commissionStatements,
    config,
    ds: {
      transaction: jest.fn(async (cb: any) => cb({
        query: jest.fn(async () => []),
        find: (_e: any, q: any) => commissionStatements.find(q),
        findOne: (_e: any, q: any) => commissionStatements.findOne(q),
        create: (_e: any, x: any) => commissionStatements.create(x),
        save: (x: any) => commissionStatements.save(x),
      })),
    },
    audit: { create: (x: any) => x, save: jest.fn(async () => ({})) },
    notify: jest.fn(async () => ({})),
    notifyTeamPaymentsView: jest.fn(async () => ({})),
  });
  (svc as any).subscriptionSummariesBatch = jest.fn(async () =>
    opts.vendors.map((v) => ({ commissionOwed: opts.owed[v.id] ?? 0 })));
  return { svc, state };
}

const vendor = (id: string): VendorRow => ({
  id, ownerId: `u-${id}`, nameAr: `نشاط ${id}`,
  revenueModel: 'commission', status: 'approved',
});

describe('R4-D423 دلتا — أول نشر بلا علامة: تهيئة وتخطٍّ، لا وسم فترة خاطئ', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('منتصف الشهر بلا علامة/كشوف: لا كشف لكسب حالي، العلامة تُهيَّأ، والشهر التالي يسوّي طبيعي', async () => {
    jest.setSystemTime(new Date('2027-01-15T12:00:00+02:00'));
    const { svc, state } = makeSvc({
      vendors: [vendor('v1')], owed: { v1: 500 }, marker: null,
    });
    const first: any = await svc.runMonthlyCommissionSettlement();
    expect(first).toMatchObject({
      period: '2026-12', created: 0, notified: 0,
      alreadySettled: true, markerInitialized: true,
    });
    expect(state.statements).toHaveLength(0);
    expect((svc as any).notify).not.toHaveBeenCalled();
    expect(state.marker()).toBe('2026-12');
    // باقي الشهر: سكوت، لا إعادة محاولة توسّم الكسب الحالي.
    const again: any = await svc.runMonthlyCommissionSettlement();
    expect(again.alreadySettled).toBe(true);
    expect(state.statements).toHaveLength(0);
    // أول الشهر التالي: الفترة المنتهية تُسوّى بمبلغها وفترتها.
    jest.setSystemTime(new Date('2027-02-01T12:00:00+02:00'));
    const feb: any = await svc.runMonthlyCommissionSettlement();
    expect(feb).toMatchObject({ period: '2027-01', created: 1, alreadySettled: false });
    expect(state.statements).toHaveLength(1);
    expect(state.statements[0]).toMatchObject({ vendorId: 'v1', period: '2027-01', amount: 500 });
    expect(state.marker()).toBe('2027-01');
  });

  it('بلا علامة لكن كشوف فترة سابقة موجودة (تسوية كود قديم): تهيئة وتخطٍّ، لا كشف إضافي موسوم خطأ', async () => {
    jest.setSystemTime(new Date('2027-01-15T12:00:00+02:00'));
    const { svc, state } = makeSvc({
      vendors: [vendor('v1'), vendor('v2')],
      owed: { v1: 100, v2: 700 },
      marker: null,
      statements: [{
        id: 'st-old', vendorId: 'v1', period: '2026-12',
        amount: 100, paidAmount: 0, status: 'pending',
      }],
    });
    const r: any = await svc.runMonthlyCommissionSettlement();
    expect(r).toMatchObject({ created: 0, alreadySettled: true, markerInitialized: true });
    // v2 (صفر في ديسمبر، كسب في يناير) لا يُكشَف موسومًا بديسمبر.
    expect(state.statements).toHaveLength(1);
    expect(state.marker()).toBe('2026-12');
  });

  it('زر المالك اليدوي بفترة صريحة يفضل شغالًا قبل التهيئة (تعويض شهر النشر مقصودًا)', async () => {
    jest.setSystemTime(new Date('2027-01-15T12:00:00+02:00'));
    const { svc, state } = makeSvc({
      vendors: [vendor('v1')], owed: { v1: 500 }, marker: null,
    });
    const r: any = await svc.runMonthlyCommissionSettlement('2026-12', 'owner-1');
    expect(r).toMatchObject({ period: '2026-12', created: 1, alreadySettled: false });
    expect(state.marker()).toBe('2026-12');
  });

  it('فشل قراءة العلامة يرمي ولا يتحول لتهيئة تضيّع تسوية مستحقة', async () => {
    jest.setSystemTime(new Date('2027-01-02T12:00:00+02:00'));
    const { svc, state } = makeSvc({
      vendors: [vendor('v1')], owed: { v1: 500 }, marker: '2026-11',
    });
    state.failConfigRead = true;
    await expect(svc.runMonthlyCommissionSettlement()).rejects.toThrow('config read failed');
    expect(state.statements).toHaveLength(0);
    expect(state.marker()).toBe('2026-11');
  });
});

describe('R4-D423 دلتا — فشل منتصف التسوية يُستأنف ويكمل الباقي بلا ازدواج', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('انهيار بعد كشف تاجرين: العلامة تفضل قديمة، والتشغيل التالي يكشف الباقي بس', async () => {
    jest.setSystemTime(new Date('2027-01-02T12:00:00+02:00'));
    const { svc, state } = makeSvc({
      vendors: [vendor('v1'), vendor('v2'), vendor('v3')],
      owed: { v1: 100, v2: 200, v3: 300 },
      marker: '2026-11',
    });
    // notify يرمي عند v2 بعد إنشاء كشفه — v3 لا يُعالَج أصلًا.
    ((svc as any).notify as jest.Mock).mockImplementation(async (ownerId: string) => {
      if (ownerId === 'u-v2') throw new Error('notify boom');
      return {};
    });
    await expect(svc.runMonthlyCommissionSettlement()).rejects.toThrow('notify boom');
    expect(state.statements.map((s) => s.vendorId)).toEqual(['v1', 'v2']);
    // العلامة لا تُكتب إلا بعد اكتمال الفترة.
    expect(state.marker()).toBe('2026-11');
    // الاستئناف: لا اختصار «أي كشف موجود» — v3 يُكشَف،
    // والموجود لا يتكرر ولا يُشعَر ثانية.
    ((svc as any).notify as jest.Mock).mockImplementation(async () => ({}));
    const resumed: any = await svc.runMonthlyCommissionSettlement();
    expect(resumed).toMatchObject({ period: '2026-12', created: 1, alreadySettled: false });
    expect(state.statements).toHaveLength(3);
    expect(new Set(state.statements.map((s) => `${s.vendorId}:${s.period}`)).size).toBe(3);
    expect(state.statements.find((s) => s.vendorId === 'v3'))
      .toMatchObject({ period: '2026-12', amount: 300 });
    expect(state.marker()).toBe('2026-12');
    const notifiedOwners = ((svc as any).notify as jest.Mock).mock.calls.map((c) => c[0]);
    expect(notifiedOwners.filter((o) => o === 'u-v1')).toHaveLength(1);
    expect(notifiedOwners.filter((o) => o === 'u-v3')).toHaveLength(1);
    // وبعد الاكتمال: سكوت تام.
    const after: any = await svc.runMonthlyCommissionSettlement();
    expect(after.alreadySettled).toBe(true);
    expect(state.statements).toHaveLength(3);
  });

  it('فشل كتابة العلامة بعد اكتمال الحلقة لا يُبتلع: يرمي، وإعادة المرور آمنة بلا تكرار', async () => {
    jest.setSystemTime(new Date('2027-01-02T12:00:00+02:00'));
    const { svc, state } = makeSvc({
      vendors: [vendor('v1'), vendor('v2')],
      owed: { v1: 100, v2: 200 },
      marker: '2026-11',
    });
    state.failNextConfigSave = true;
    await expect(svc.runMonthlyCommissionSettlement()).rejects.toThrow('config save failed');
    expect(state.statements).toHaveLength(2);
    expect(state.marker()).toBe('2026-11');
    const retry: any = await svc.runMonthlyCommissionSettlement();
    expect(retry).toMatchObject({ period: '2026-12', created: 0, alreadySettled: false });
    expect(state.statements).toHaveLength(2);
    expect(state.marker()).toBe('2026-12');
  });

  it('مجاور: الكل صفر في فترة مستحقة — العلامة تتقدم فلا يُوسم كسب لاحق بالفترة السابقة', async () => {
    jest.setSystemTime(new Date('2027-01-02T12:00:00+02:00'));
    const { svc, state } = makeSvc({
      vendors: [vendor('v1')], owed: { v1: 0 }, marker: '2026-11',
    });
    const r: any = await svc.runMonthlyCommissionSettlement();
    expect(r).toMatchObject({ created: 0, skippedZero: 1, alreadySettled: false });
    expect(state.marker()).toBe('2026-12');
  });
});
