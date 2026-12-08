// «فاتح دلوقتي» — وحدة: منطق الفتح/الإغلاق بتوقيت القاهرة.
// ديسمبر 2026 توقيت شتوي (EET = UTC+2)، فاللحظات مبنية بـ UTC
// بإزاحة +2 ثابتة: 09:00 قاهرة = 07:00 UTC.
import {
  vendorClosedStatus, isOpenNow, cairoParts,
  validateVendorClosedInput, assertWholeVacationRange,
} from './open-now';

/** لحظة UTC من وقت قاهرة «HH:MM» في يوم ديسمبر 2026 (UTC+2). */
function cairoAt(day: number, hhmm: string): Date {
  const [hh, mm] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 11, day, hh - 2, mm, 0, 0));
}

describe('open-now: cairoParts', () => {
  it('يقرأ تاريخ/يوم/دقائق القاهرة من لحظة UTC', () => {
    // الثلاثاء 8 ديسمبر 2026، 10:30 قاهرة = 08:30 UTC.
    const p = cairoParts(new Date(Date.UTC(2026, 11, 8, 8, 30)));
    expect(p.date).toBe('2026-12-08');
    expect(p.weekday).toBe(2); // الثلاثاء
    expect(p.minutes).toBe(10 * 60 + 30);
  });
});

describe('open-now: vendorClosedStatus', () => {
  it('تاجر مظبطش حاجة فاتح على طول', () => {
    const s = vendorClosedStatus({}, cairoAt(8, '03:00'));
    expect(s.closed).toBe(false);
    expect(s.reason).toBeNull();
    expect(s.messageAr).toBeNull();
    expect(isOpenNow({}, cairoAt(8, '03:00'))).toBe(true);
  });

  it('حدود ساعات العمل: يفتح بالظبط على ساعة الفتح ويقفل بالظبط على ساعة القفل', () => {
    const v = { workingHours: { from: '09:00', to: '22:00' } };
    expect(vendorClosedStatus(v, cairoAt(8, '08:59')).closed).toBe(true);
    expect(vendorClosedStatus(v, cairoAt(8, '08:59')).reason).toBe('outside_hours');
    expect(vendorClosedStatus(v, cairoAt(8, '09:00')).closed).toBe(false);
    expect(vendorClosedStatus(v, cairoAt(8, '21:59')).closed).toBe(false);
    expect(vendorClosedStatus(v, cairoAt(8, '22:00')).closed).toBe(true);
    expect(vendorClosedStatus(v, cairoAt(8, '22:00')).reason).toBe('outside_hours');
    expect(isOpenNow(v, cairoAt(8, '12:00'))).toBe(true);
    expect(isOpenNow(v, cairoAt(8, '23:00'))).toBe(false);
  });

  it('قبل الفتح بيقول ميعاد فتح النهاردة', () => {
    const s = vendorClosedStatus({ workingHours: { from: '09:00', to: '22:00' } }, cairoAt(8, '07:00'));
    expect(s.closed).toBe(true);
    expect(s.reopensAt).not.toBeNull();
    const r = cairoParts(s.reopensAt!);
    expect(r.date).toBe('2026-12-08');
    expect(r.minutes).toBe(9 * 60);
    expect(s.messageAr).toContain('يفتح اليوم الساعة 09:00');
  });

  it('يوم مش من أيام العمل مقفول (الجمعة خارج الأحد–الخميس)', () => {
    // 11 ديسمبر 2026 جمعة.
    const v = { workingDays: [0, 1, 2, 3, 4] };
    const s = vendorClosedStatus(v, cairoAt(11, '12:00'));
    expect(s.closed).toBe(true);
    expect(s.reason).toBe('day_off');
    expect(s.messageAr).toContain('ليس من أيام العمل');
    // السبت 12 ديسمبر برضه خارج القائمة.
    expect(vendorClosedStatus(v, cairoAt(12, '12:00')).closed).toBe(true);
    // الأحد 13 ديسمبر يوم شغل.
    expect(vendorClosedStatus(v, cairoAt(13, '12:00')).closed).toBe(false);
  });

  it('الإجازة شاملة الطرفين: أول يوم وآخر يوم مقفولين، واليوم اللي بعدها فاتح', () => {
    const v = { closedFrom: '2026-12-10', closedUntil: '2026-12-12', closedReason: 'سفر' };
    expect(vendorClosedStatus(v, cairoAt(10, '12:00'))).toMatchObject({ closed: true, reason: 'vacation' });
    expect(vendorClosedStatus(v, cairoAt(12, '12:00'))).toMatchObject({ closed: true, reason: 'vacation' });
    expect(vendorClosedStatus(v, cairoAt(10, '12:00')).messageAr).toContain('سفر');
    expect(vendorClosedStatus(v, cairoAt(9, '12:00')).closed).toBe(false);
    expect(vendorClosedStatus(v, cairoAt(13, '12:00')).closed).toBe(false);
    // إعادة الفتح بعد الإجازة: الأحد 13 ديسمبر.
    const reopen = cairoParts(vendorClosedStatus(v, cairoAt(11, '12:00')).reopensAt!);
    expect(reopen.date).toBe('2026-12-13');
  });

  it('الإجازة بتغلب ساعات العمل (مقفول حتى في وقت الشغل)', () => {
    const v = {
      workingHours: { from: '09:00', to: '22:00' },
      closedFrom: '2026-12-10', closedUntil: '2026-12-10',
    };
    expect(vendorClosedStatus(v, cairoAt(10, '12:00')).reason).toBe('vacation');
  });

  it('بعد القفل بيرجع يفتح تاني يوم على ساعة الفتح', () => {
    const s = vendorClosedStatus({ workingHours: { from: '09:00', to: '22:00' } }, cairoAt(8, '23:00'));
    const r = cairoParts(s.reopensAt!);
    expect(r.date).toBe('2026-12-09');
    expect(r.minutes).toBe(9 * 60);
  });
});

describe('open-now: validateVendorClosedInput', () => {
  it('بيقبل باتش سليم ويرتب الأيام وينضف السبب', () => {
    const out = validateVendorClosedInput({
      workingDays: [5, 1, 1], workingHours: { from: '09:00', to: '22:00' },
      closedFrom: '2026-12-10', closedUntil: '2026-12-12', closedReason: '  سفر  ',
    });
    expect(out.workingDays).toEqual([1, 5]);
    expect(out.workingHours).toEqual({ from: '09:00', to: '22:00' });
    expect(out.closedReason).toBe('سفر');
  });

  it('null الصريح بيمسح الحقل، والغايب بيتساب', () => {
    const out = validateVendorClosedInput({ workingDays: null, workingHours: null, closedFrom: null, closedUntil: null });
    expect(out.workingDays).toBeNull();
    expect(out.workingHours).toBeNull();
    expect(out.closedFrom).toBeNull();
    expect(validateVendorClosedInput({})).toEqual({});
  });

  it('بيرفض ساعات بصيغة غلط أو بدء بعد الإغلاق أو مساوي ليه', () => {
    expect(() => validateVendorClosedInput({ workingHours: { from: '9:00', to: '22:00' } })).toThrow();
    expect(() => validateVendorClosedInput({ workingHours: { from: '22:00', to: '09:00' } })).toThrow();
    expect(() => validateVendorClosedInput({ workingHours: { from: '09:00', to: '09:00' } })).toThrow();
    expect(() => validateVendorClosedInput({ workingHours: { from: '25:00', to: '26:00' } })).toThrow();
  });

  it('بيرفض أيام برّه 0–6 أو قائمة فاضية', () => {
    expect(() => validateVendorClosedInput({ workingDays: [7] })).toThrow();
    expect(() => validateVendorClosedInput({ workingDays: [-1] })).toThrow();
    expect(() => validateVendorClosedInput({ workingDays: [] })).toThrow();
    expect(() => validateVendorClosedInput({ workingDays: 'كل يوم' as never })).toThrow();
  });

  it('بيرفض تاريخ إجازة بصيغة غلط أو بداية بعد النهاية أو نص نطاق', () => {
    expect(() => validateVendorClosedInput({ closedFrom: '10/12/2026' })).toThrow();
    expect(() => validateVendorClosedInput({ closedFrom: '2026-02-30' })).toThrow();
    expect(() => validateVendorClosedInput({ closedFrom: '2026-12-12', closedUntil: '2026-12-10' })).toThrow();
    expect(() => validateVendorClosedInput({ closedFrom: '2026-12-10', closedUntil: null })).toThrow();
    expect(() => validateVendorClosedInput({ closedFrom: null, closedUntil: '2026-12-10' })).toThrow();
  });
});

describe('open-now: assertWholeVacationRange', () => {
  it('الطرفين مع بعض أو الاتنين ممسوحين بس', () => {
    expect(() => assertWholeVacationRange('2026-12-10', null)).toThrow();
    expect(() => assertWholeVacationRange(null, '2026-12-10')).toThrow();
    expect(() => assertWholeVacationRange('2026-12-12', '2026-12-10')).toThrow();
    expect(() => assertWholeVacationRange('2026-12-10', '2026-12-12')).not.toThrow();
    expect(() => assertWholeVacationRange(null, null)).not.toThrow();
    expect(() => assertWholeVacationRange(undefined, undefined)).not.toThrow();
  });
});
