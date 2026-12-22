// R4-D422..D426 — انحدارات المنطقة الزمنية (تدقيق timezone-audit):
// مجدول منتصف ليل القاهرة، تعويض كشف عمولة فات يوم 1، إخفاء
// رسوم سارية غير مكتملة، تثبيت آخر الشهر، وفروق تقويمية عبر DST
// + يوم قاهرة في كشف المندوب. كلها نقية/مُحاكاة — بلا قاعدة.
jest.mock('./people/people.module', () => ({
  PeopleService: class MockPeopleService {},
}));
import * as fs from 'fs';
import * as path from 'path';
import {
  addCalendarMonth,
  addCalendarDays,
  calendarDayDiff,
  cairoDayStr,
  cairoDayStartInstant,
  nextCairoMidnight,
  msUntilNextCairoMidnight,
} from './calendar';
import { activationPowersOn, PendingTerms } from './vendor-activation';
import {
  paidWithinDays,
  commissionSettlementDuePeriod,
} from './people/subscription-math';
import {
  computeCourierStatement,
  type CourierStatementDeliveryInput,
} from './people/courier-statement';
import {
  SubscriptionSchedulerService,
  nextDailyRunDelayMs,
  DAILY_BOOT_CATCHUP_MS,
  DAILY_MIDNIGHT_BUFFER_MS,
} from './people/subscription-scheduler.service';

const pt = (over: Partial<PendingTerms>): PendingTerms => ({
  kind: 'fee_change',
  amountMonthly: 700,
  commissionPercent: 0,
  revenueModel: 'subscription',
  effectiveDate: '2027-01-01',
  agreedAt: null,
  paidConfirmedAt: null,
  ...over,
});

describe('R4-D422 — التيك اليومي عند منتصف ليل القاهرة', () => {
  it('شتاءً (+2): منتصف الليل التالي 22:00Z', () => {
    const now = new Date('2026-12-10T10:00:00Z'); // 12:00 قاهرة
    expect(nextCairoMidnight(now).toISOString()).toBe(
      '2026-12-10T22:00:00.000Z',
    );
    expect(msUntilNextCairoMidnight(now)).toBe(12 * 3600000);
  });
  it('صيفًا (+3): منتصف الليل التالي 21:00Z', () => {
    const now = new Date('2026-07-10T09:00:00Z'); // 12:00 قاهرة
    expect(nextCairoMidnight(now).toISOString()).toBe(
      '2026-07-10T21:00:00.000Z',
    );
  });
  it('تقديم الربيع: منتصف ليل 24 أبريل غير موجود (00:00 -> 01:00) فالتيك عند أول لحظة في اليوم', () => {
    const now = new Date('2026-04-23T10:00:00Z'); // 12:00 قاهرة +2
    const next = nextCairoMidnight(now);
    expect(next.toISOString()).toBe('2026-04-23T22:00:00.000Z'); // 01:00 +3
    expect(cairoDayStr(next)).toBe('2026-04-24');
    expect(cairoDayStartInstant('2026-04-24').toISOString()).toBe(
      '2026-04-23T22:00:00.000Z',
    );
  });
  it('رجوع الخريف: يوم 29 أكتوبر 25 ساعة والتيك عند منتصف ليله الحقيقي', () => {
    const now = new Date('2026-10-29T09:00:00Z'); // 12:00 قاهرة +3
    expect(nextCairoMidnight(now).toISOString()).toBe(
      '2026-10-29T22:00:00.000Z',
    );
    expect(msUntilNextCairoMidnight(now)).toBe(13 * 3600000);
    // أسبوع الرجوع كله 169 ساعة بين منتصفي الليل المحليين.
    const week =
      cairoDayStartInstant('2026-10-30').getTime() -
      cairoDayStartInstant('2026-10-23').getTime();
    expect(week).toBe(169 * 3600000);
  });
  it('حد التأخر: تعويض الإقلاع ساعة على الأكثر، ومنتصف الليل الأقرب يسبق', () => {
    const afterBoundary = new Date('2026-12-09T22:30:00Z'); // 00:30 قاهرة 10 ديسمبر
    expect(nextDailyRunDelayMs(afterBoundary, true)).toBe(
      DAILY_BOOT_CATCHUP_MS,
    );
    const beforeMidnight = new Date('2026-12-10T21:30:00Z'); // 23:30 قاهرة
    expect(nextDailyRunDelayMs(beforeMidnight, true)).toBe(
      30 * 60000 + DAILY_MIDNIGHT_BUFFER_MS,
    );
    // بلا تعويض إقلاع: منتصف الليل التالي دايمًا (حتى لو بعد ~24 ساعة).
    expect(nextDailyRunDelayMs(afterBoundary, false)).toBe(
      23.5 * 3600000 + DAILY_MIDNIGHT_BUFFER_MS,
    );
  });
  it('تشغيلة الإقلاع لا تعلّق فورًا (R43 suspend:false محفوظ)', async () => {
    const suspended: string[] = [];
    let settlementCalls = 0;
    const fake = {
      subscriptionGraceDays: () => Promise.resolve(7),
      schedulerSnapshot: () =>
        Promise.resolve([
          {
            vendor: {
              id: 'v1',
              nameAr: 'نشاط',
              status: 'approved',
              manuallySuspended: false,
              revenueModel: 'subscription',
            },
            summary: {
              owedMonths: 2,
              owedAmount: 600,
              startsAt: '2026-10-01',
              paidMonths: [],
              lastPaidAt: null,
              endsAt: null,
            },
            subscription: { id: 's1', status: 'active', graceUntil: null },
          },
        ]),
      expireGrace: () => Promise.resolve(false),
      suspendVendorInternal: (id: string) => {
        suspended.push(id);
        return Promise.resolve();
      },
      sendDueReminder: () => Promise.resolve({ sent: true }),
      runMonthlyCommissionSettlement: () => {
        settlementCalls++;
        return Promise.resolve({
          period: '2026-11',
          created: 0,
          notified: 0,
          skippedZero: 0,
          skippedExisting: 0,
          alreadySettled: true,
        });
      },
      runCommissionReminderSweep: () =>
        Promise.resolve({
          date: '2026-12-10',
          reminded: 0,
          escalated: 0,
          skipped: 0,
        }),
      runActivationSweep: () => Promise.resolve({ transitioned: 0 }),
    };
    const svc = new SubscriptionSchedulerService(fake as never);
    svc.start();
    const deadline = Date.now() + 5000;
    while (settlementCalls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    svc.stop();
    expect(settlementCalls).toBe(1);
    expect(suspended).toEqual([]);
    expect(svc.getLastRun()?.suspensionSkipped.map((x) => x.vendorId)).toEqual([
      'v1',
    ]);
  });
});

describe('R4-D423 — تعويض كشف العمولة إن فات يوم 1', () => {
  it('يوم 1: الفترة السابقة مستحقة', () => {
    expect(commissionSettlementDuePeriod('2027-01-01', '2026-11')).toBe(
      '2026-12',
    );
  });
  it('بلا علامة (أول نشر): لا تعويض تلقائي — الخدمة تهيّئ العلامة وتتخطى', () => {
    expect(commissionSettlementDuePeriod('2027-01-01', null)).toBeNull();
    expect(commissionSettlementDuePeriod('2027-01-15', undefined)).toBeNull();
  });
  it('فات يوم 1 (العملية وقفت): يوم 2 وأي يوم بعده يعوّض الفترة نفسها', () => {
    expect(commissionSettlementDuePeriod('2027-01-02', '2026-11')).toBe(
      '2026-12',
    );
    expect(commissionSettlementDuePeriod('2027-01-20', '2026-11')).toBe(
      '2026-12',
    );
  });
  it('اتسوّت خلاص: لا تعويض ولا تكرار', () => {
    expect(commissionSettlementDuePeriod('2027-01-02', '2026-12')).toBeNull();
    expect(commissionSettlementDuePeriod('2027-01-20', '2026-12')).toBeNull();
  });
  it('وقف شهر كامل: الفترة السابقة فقط (لا وسم شهرين بفترة أقدم)', () => {
    expect(commissionSettlementDuePeriod('2027-03-05', '2026-12')).toBe(
      '2027-02',
    );
  });
  it('المهمة اليومية تستدعي التسوية يوم 2 (لا يوم 1 بس)', async () => {
    let calls = 0;
    const fake = {
      subscriptionGraceDays: () => Promise.resolve(7),
      schedulerSnapshot: () => Promise.resolve([]),
      runMonthlyCommissionSettlement: () => {
        calls++;
        return Promise.resolve({
          period: '2026-12',
          created: 1,
          notified: 1,
          skippedZero: 0,
          skippedExisting: 0,
          alreadySettled: false,
        });
      },
      runCommissionReminderSweep: () =>
        Promise.resolve({
          date: '2027-01-02',
          reminded: 0,
          escalated: 0,
          skipped: 0,
        }),
      runActivationSweep: () => Promise.resolve({ transitioned: 0 }),
    };
    const svc = new SubscriptionSchedulerService(fake as never);
    const report = await svc.runDailyJob(new Date('2027-01-02T10:00:00Z'));
    expect(calls).toBe(1);
    expect(report.commissionSettlement?.period).toBe('2026-12');
    expect(report.commissionSettlement?.created).toBe(1);
  });
});

describe('R4-D424 — رسوم سارية غير مكتملة تخفي النشاط من يوم تنفيذها', () => {
  it('active + رسوم سارية اليوم بلا موافقة/دفع -> مقفول (زي التجربة المنتهية)', () => {
    expect(
      activationPowersOn('active', null, '2027-01-01', 'approved', pt({})),
    ).toBe(false);
    expect(
      activationPowersOn('active', null, '2027-01-05', 'approved', pt({})),
    ).toBe(false);
  });
  it('قبل تاريخ التنفيذ: شغال بالرسوم القديمة', () => {
    expect(
      activationPowersOn('active', null, '2026-12-31', 'approved', pt({})),
    ).toBe(true);
  });
  it('مكتملة (وافق ودفع) أو عمولة-فقط وافق: شغال لحد تطبيق الانتقال', () => {
    expect(
      activationPowersOn(
        'active',
        null,
        '2027-01-01',
        'approved',
        pt({ agreedAt: 'x', paidConfirmedAt: 'y' }),
      ),
    ).toBe(true);
    expect(
      activationPowersOn(
        'active',
        null,
        '2027-01-01',
        'approved',
        pt({ amountMonthly: 0, commissionPercent: 10, agreedAt: 'x' }),
      ),
    ).toBe(true);
    // وافق ولسه مدفعش اشتراكًا: مقفول عند التاريخ.
    expect(
      activationPowersOn(
        'active',
        null,
        '2027-01-01',
        'approved',
        pt({ agreedAt: 'x' }),
      ),
    ).toBe(false);
  });
  it('تجربة شغالة + رسوم سارية غير مكتملة -> شغالة لحد انتهاء التجربة (P2-1)؛ وبلا pendingTerms السلوك القديم', () => {
    // P2-1: fee due mid-trial does not pause the running trial
    // (full-powers promise); pause lands at trial end if unpaid.
    expect(
      activationPowersOn(
        'trial',
        '2027-01-10',
        '2027-01-01',
        'approved',
        pt({}),
      ),
    ).toBe(true);
    expect(
      activationPowersOn(
        'trial',
        '2027-01-10',
        '2027-01-11',
        'approved',
        pt({}),
      ),
    ).toBe(false);
    expect(activationPowersOn('active', null, '2027-01-01', 'approved')).toBe(
      true,
    );
    expect(
      activationPowersOn('active', null, '2027-01-01', 'approved', null),
    ).toBe(true);
  });
  it('تجهيز pending قبل الاعتماد لا ينكسر برسوم مستقبلية', () => {
    expect(
      activationPowersOn(
        'active',
        null,
        '2026-12-10',
        'pending',
        pt({ effectiveDate: '2027-01-01' }),
      ),
    ).toBe(true);
  });
});

describe('R4-D425 — شهر مثبّت على آخر يوم (31 يناير لا يعدي لمارس)', () => {
  it('31 يناير + شهر = 28 فبراير (29 في الكبيسة)', () => {
    expect(addCalendarMonth('2027-01-31', 1)).toBe('2027-02-28');
    expect(addCalendarMonth('2028-01-31', 1)).toBe('2028-02-29');
    expect(addCalendarMonth('2027-03-31', 1)).toBe('2027-04-30');
    expect(addCalendarMonth('2027-01-15', 1)).toBe('2027-02-15');
  });
  it('التدوير خطوة خطوة يفضل مثبّتًا', () => {
    let d = addCalendarMonth('2027-01-31', 1);
    d = addCalendarMonth(d, 1);
    expect(d).toBe('2027-03-28');
  });
  it('لا setMonth خام متبقٍ في مواضع endsAt الثلاثة', () => {
    for (const rel of [
      'catalog/catalog.module.ts',
      'people/people.module.ts',
    ]) {
      const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      expect(src).not.toMatch(/\.setMonth\(/);
    }
  });
});

describe('R4-D426 — فروق تقويمية عبر DST ويوم قاهرة لا UTC', () => {
  it('دفع قبل 7 أيام تقويمية عبر رجوع الخريف (169 ساعة) يحتفظ بالحماية', () => {
    expect(paidWithinDays('2026-10-23', '2026-10-30', 7)).toBe(true);
    expect(paidWithinDays('2026-10-22', '2026-10-30', 7)).toBe(false);
    expect(calendarDayDiff('2026-10-23', '2026-10-30')).toBe(7);
  });
  it('نوافذ +7/-6 أيام تقويمية لا تنزاح قرب منتصف الليل في أسبوع DST', () => {
    expect(addCalendarDays('2026-10-29', 7)).toBe('2026-11-05');
    expect(addCalendarDays('2026-04-24', -6)).toBe('2026-04-18');
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
  });
  it('حدث 00:30 قاهرة يومه القاهري، لا يوم UTC السابق', () => {
    expect(cairoDayStr(new Date('2027-01-01T22:30:00Z'))).toBe('2027-01-02'); // 00:30 +2
    expect(cairoDayStr(new Date('2026-07-01T21:30:00Z'))).toBe('2026-07-02'); // 00:30 +3
    expect(cairoDayStartInstant('2027-01-02').toISOString()).toBe(
      '2027-01-01T22:00:00.000Z',
    );
    expect(cairoDayStartInstant('2026-07-02').toISOString()).toBe(
      '2026-07-01T21:00:00.000Z',
    );
  });
  it('كشف المندوب: توصيلة 00:30 قاهرة 2 يناير داخل from=2 وخارج to=1', () => {
    const delivery = {
      deliveryId: 'd1',
      orderId: 'o1',
      orderNumber: 'DN-1',
      vendorId: 'v1',
      vendorName: 'مطعم',
      fee: 15,
      deliveredAt: new Date('2027-01-01T22:30:00Z'),
      orderPaymentStatus: 'paid',
      orderTotal: 200,
    } as unknown as CourierStatementDeliveryInput;
    expect(
      computeCourierStatement([delivery], { from: '2027-01-02' }).totals
        .deliveredCount,
    ).toBe(1);
    expect(
      computeCourierStatement([delivery], { to: '2027-01-01' }).totals
        .deliveredCount,
    ).toBe(0);
    expect(
      computeCourierStatement([delivery], {
        from: '2027-01-02',
        to: '2027-01-02',
      }).totals.feesEarned,
    ).toBe(15);
  });
});
