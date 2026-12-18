// الطلب الدوري المتكرر — اختبارات وحداتية للدوال النقية
// (recurring-schedule.ts): مواعيد القاهرة، مهلة التأكيد 12 ساعة،
// فحص مدخلات الاشتراك. بلا قاعدة بيانات وبلا Nest.
import {
  normalizeHHMM,
  cairoParts,
  cairoWallToUtc,
  nextWeeklyRun,
  draftExpiresAt,
  isDraftExpired,
  checkRecurringInput,
  RECURRING_DRAFT_CONFIRM_HOURS,
  WEEKDAY_AR,
} from './recurring-schedule';

describe('normalizeHHMM', () => {
  it('يطبّع الساعة («9:00» ← «09:00») ويرفض غير الصحيح', () => {
    expect(normalizeHHMM('9:00')).toBe('09:00');
    expect(normalizeHHMM('10:00')).toBe('10:00');
    expect(normalizeHHMM('23:59')).toBe('23:59');
    expect(normalizeHHMM('24:00')).toBeNull();
    expect(normalizeHHMM('10:60')).toBeNull();
    expect(normalizeHHMM('10')).toBeNull();
    expect(normalizeHHMM('')).toBeNull();
    expect(normalizeHHMM(10)).toBeNull();
  });
});

describe('توقيت القاهرة', () => {
  it('2026-12-08 ثلاثاء — أجزاء القاهرة صحيحة', () => {
    // 2026-12-08 10:00 UTC = 12:00 بتوقيت القاهرة (شتوي +2).
    const p = cairoParts(new Date('2026-12-08T10:00:00Z'));
    expect(p.date).toBe('2026-12-08');
    expect(p.weekday).toBe(2);
    expect(p.hhmm).toBe('12:00');
  });
  it('تحويل وقت حائطي بالقاهرة إلى UTC (شتاء +2)', () => {
    // الخميس 2026-12-10 10:00 بالقاهرة = 08:00 UTC.
    expect(cairoWallToUtc(2026, 12, 10, 10, 0).toISOString()).toBe(
      '2026-12-10T08:00:00.000Z',
    );
  });
  it('تحويل وقت حائطي بالقاهرة إلى UTC (صيف +3)', () => {
    // الخميس 2026-07-09 10:00 بالقاهرة = 07:00 UTC (توقيت صيفي).
    expect(cairoWallToUtc(2026, 7, 9, 10, 0).toISOString()).toBe(
      '2026-07-09T07:00:00.000Z',
    );
  });
});

describe('nextWeeklyRun — «كل خميس الساعة 10»', () => {
  // الثلاثاء 2026-12-08 12:00 بالقاهرة (10:00 UTC).
  const tueNoon = new Date('2026-12-08T10:00:00Z');
  it('من الثلاثاء: الخميس الجاي 10:00 بالقاهرة', () => {
    expect(nextWeeklyRun(4, '10:00', tueNoon).toISOString()).toBe(
      '2026-12-10T08:00:00.000Z',
    );
  });
  it('نفس اليوم ووقته لسه مجاش: النهارده', () => {
    // الثلاثاء 08:00 بالقاهرة (06:00 UTC) — موعد الثلاثاء 10:00 لسه مجاش.
    expect(
      nextWeeklyRun(2, '10:00', new Date('2026-12-08T06:00:00Z')).toISOString(),
    ).toBe('2026-12-08T08:00:00.000Z');
  });
  it('نفس اليوم ووقته عدى: الأسبوع الجاي', () => {
    // الثلاثاء 12:00 بالقاهرة — موعد الثلاثاء 10:00 عدى.
    expect(nextWeeklyRun(2, '10:00', tueNoon).toISOString()).toBe(
      '2026-12-15T08:00:00.000Z',
    );
  });
  it('وقت دلوقتي بالظبط: الأسبوع الجاي (حصرًا بعد now)', () => {
    expect(nextWeeklyRun(2, '12:00', tueNoon).toISOString()).toBe(
      '2026-12-15T10:00:00.000Z',
    );
  });
  it('يرفض يومًا أو وقتًا غير صحيح', () => {
    expect(() => nextWeeklyRun(7, '10:00', tueNoon)).toThrow();
    expect(() => nextWeeklyRun(4, '25:00', tueNoon)).toThrow();
  });
  it('أسماء الأيام: 4 = الخميس', () => {
    expect(WEEKDAY_AR[4]).toBe('الخميس');
    expect(WEEKDAY_AR[0]).toBe('الأحد');
  });
});

describe('مهلة تأكيد المسودة — 12 ساعة', () => {
  it('الثابت 12 ساعة، والانتهاء بعدها', () => {
    expect(RECURRING_DRAFT_CONFIRM_HOURS).toBe(12);
    const created = new Date('2026-12-10T08:00:00Z');
    expect(draftExpiresAt(created).toISOString()).toBe(
      '2026-12-10T20:00:00.000Z',
    );
    expect(
      isDraftExpired(draftExpiresAt(created), new Date('2026-12-10T19:59:59Z')),
    ).toBe(false);
    expect(
      isDraftExpired(draftExpiresAt(created), new Date('2026-12-10T20:00:00Z')),
    ).toBe(true);
    expect(
      isDraftExpired(draftExpiresAt(created), new Date('2026-12-11T08:00:00Z')),
    ).toBe(true);
  });
});

describe('checkRecurringInput', () => {
  const base = {
    name: 'طلب الخميس من سوبر ماركت الخير',
    vendorId: 'v1',
    items: [{ productId: 'p1', quantity: 2 }],
    dayOfWeek: 4,
    timeOfDay: '10:00',
    addressId: 'a1',
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
  };
  it('يقبل مدخلات صحيحة ويطبّع الوقت', () => {
    const r = checkRecurringInput({ ...base, timeOfDay: '9:00' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.timeOfDay).toBe('09:00');
      expect(r.value.dayOfWeek).toBe(4);
    }
  });
  it('يرفض: اسم فارغ، سلة فارغة، كمية 0، يوم 7، وقت غير صحيح', () => {
    expect(checkRecurringInput({ ...base, name: '  ' }).ok).toBe(false);
    expect(checkRecurringInput({ ...base, items: [] }).ok).toBe(false);
    expect(
      checkRecurringInput({
        ...base,
        items: [{ productId: 'p1', quantity: 0 }],
      }).ok,
    ).toBe(false);
    expect(
      checkRecurringInput({
        ...base,
        items: [{ productId: 'p1', quantity: 100 }],
      }).ok,
    ).toBe(false);
    expect(checkRecurringInput({ ...base, dayOfWeek: 7 }).ok).toBe(false);
    expect(checkRecurringInput({ ...base, timeOfDay: '10' }).ok).toBe(false);
  });
  it('يرفض منتجًا مكررًا في السلة', () => {
    const r = checkRecurringInput({
      ...base,
      items: [
        { productId: 'p1', quantity: 1 },
        { productId: 'p1', quantity: 1 },
      ],
    });
    expect(r.ok).toBe(false);
  });
  it('التوصيل بلا عنوان مرفوض، والاستلام بلا عنوان مقبول', () => {
    const noAddr = { ...base, addressId: undefined };
    expect(checkRecurringInput(noAddr).ok).toBe(false);
    const pickup = { ...base, addressId: undefined, deliveryType: 'pickup' };
    const r = checkRecurringInput(pickup);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.addressId).toBeNull();
  });
});
