// تأخر عمولة التاجر + تجميد النشاط (أحمد 2026-12-11) — المنطق
// النقي: مهلة الكشف، التأخر، حساب التمديد، وقرار كتم إشعار النشاط
// وقت التجميد (المستحقات والتجميد/فكه توصل، وإشعارات العميل العادي
// توصل، وباقي إشعارات النشاط تتكتم عن التاجر وفريقه).
import {
  addDaysToDayStr,
  commissionStatementDueOn,
  isCommissionStatementLate,
  extendedDueOn,
  isActivityNotificationForFreeze,
  isActivityFrozen,
  assertActivityNotFrozen,
  shouldSuppressFrozenNotification,
  COMMISSION_REMINDER_DAYS,
} from './commission-freeze';
import type { DataSource } from 'typeorm';
import { Vendor, VendorTeamMember } from './entities';

describe('مهلة كشف العمولة والتأخر', () => {
  it('المهلة الأصلية أسبوع بعد يوم الكشف، والتأخر من اليوم اللي بعده', () => {
    expect(COMMISSION_REMINDER_DAYS).toBe(7);
    expect(commissionStatementDueOn('2026-12-01')).toBe('2026-12-08');
    expect(isCommissionStatementLate('2026-12-08', '2026-12-01')).toBe(false);
    expect(isCommissionStatementLate('2026-12-09', '2026-12-01')).toBe(true);
  });
  it('المهلة الممدودة تحل محل الأسبوع', () => {
    expect(commissionStatementDueOn('2026-12-01', '2026-12-20')).toBe(
      '2026-12-20',
    );
    expect(
      isCommissionStatementLate('2026-12-15', '2026-12-01', '2026-12-20'),
    ).toBe(false);
    expect(
      isCommissionStatementLate('2026-12-21', '2026-12-01', '2026-12-20'),
    ).toBe(true);
  });
  it('عبور آخر الشهر والسنة في إضافة الأيام', () => {
    expect(addDaysToDayStr('2026-12-28', 7)).toBe('2027-01-04');
    expect(addDaysToDayStr('2026-02-24', 7)).toBe('2026-03-03');
  });
});

describe('حساب تمديد المهلة', () => {
  it('أيام تُضاف لآخر مهلة قائمة لو لسه ما عدّتش', () => {
    expect(
      extendedDueOn({
        today: '2026-12-05',
        currentDueOn: '2026-12-08',
        days: 7,
      }),
    ).toBe('2026-12-15');
  });
  it('أيام تُضاف لليوم لو المهلة عدّت خلاص (التاجر متأخر فعلًا)', () => {
    expect(
      extendedDueOn({
        today: '2026-12-12',
        currentDueOn: '2026-12-08',
        days: 7,
      }),
    ).toBe('2026-12-19');
  });
  it('تاريخ صريح بعد المهلة الحالية وبعد النهاردة بس', () => {
    expect(
      extendedDueOn({
        today: '2026-12-05',
        currentDueOn: '2026-12-08',
        until: '2026-12-31',
      }),
    ).toBe('2026-12-31');
    expect(
      extendedDueOn({
        today: '2026-12-05',
        currentDueOn: '2026-12-08',
        until: '2026-12-08',
      }),
    ).toBeNull();
    expect(
      extendedDueOn({
        today: '2026-12-12',
        currentDueOn: '2026-12-08',
        until: '2026-12-10',
      }),
    ).toBeNull();
  });
  it('مدخلات غير صالحة ترجع null', () => {
    for (const days of [0, -3, 91, 1.5, 'x', undefined, null]) {
      expect(
        extendedDueOn({
          today: '2026-12-05',
          currentDueOn: '2026-12-08',
          days,
        }),
      ).toBeNull();
    }
    expect(
      extendedDueOn({
        today: '2026-12-05',
        currentDueOn: '2026-12-08',
        until: '31/12/2026',
      }),
    ).toBeNull();
  });
});

describe('كتم إشعارات النشاط وقت التجميد', () => {
  const vendorId = '11111111-1111-4111-8111-111111111111';
  const ownerId = '22222222-2222-4222-8222-222222222222';
  it('إشعار نشاط (طلب/حجز/تقييم) يتكتم', () => {
    for (const type of [
      'order',
      'booking',
      'delivery',
      'review',
      'ad',
      'payment',
      'service_request',
    ]) {
      expect(isActivityNotificationForFreeze(ownerId, type, { vendorId })).toBe(
        true,
      );
    }
  });
  it('إشعارات المستحقات والتجميد/فكه والتمديد توصل', () => {
    for (const type of [
      'commission',
      'commission_monthly_due',
      'commission_due_reminder',
      'commission_extension',
      'activity_frozen',
      'activity_unfrozen',
      'subscription',
    ]) {
      expect(isActivityNotificationForFreeze(ownerId, type, { vendorId })).toBe(
        false,
      );
    }
  });
  // فريق 13 جولة 1 (2026-12-12): أنواع مستحقات/حالة حساب كانت
  // تتكتم عن المجمّد فلا يعرف تغيير رسومه ولا تذكير اشتراكه.
  it('تغيير الرسوم ووقف الشروط وتذكير الاشتراك والتفعيل توصل وقت التجميد', () => {
    for (const type of [
      'vendor_fee_change',
      'vendor_terms_paused',
      'vendor_terms_agreed',
      'vendor_terms_pending',
      'subscription_first_payment_due',
      'subscription_due_reminder',
      'subscription_suspended',
      'commission_late_escalation',
      'vendor_activated',
      'vendor_reactivated',
      'vendor_trial_started',
      'vendor',
    ]) {
      expect(isActivityNotificationForFreeze(ownerId, type, { vendorId })).toBe(
        false,
      );
    }
  });
  it('إشعاره كعميل عادي يوصل (صلاحيات العميل العادي شغالة)', () => {
    expect(
      isActivityNotificationForFreeze(ownerId, 'order', {
        vendorId,
        customerId: ownerId,
      }),
    ).toBe(false);
  });
  it('إشعار بلا vendorId مش إشعار نشاط', () => {
    expect(isActivityNotificationForFreeze(ownerId, 'order', {})).toBe(false);
    expect(isActivityNotificationForFreeze(ownerId, 'order', null)).toBe(false);
  });
  it('قرار الكتم الكامل يقرأ من مدير معاملة (EntityManager) زي الـDataSource — R4-D440', async () => {
    // اللي بينادي من داخل معاملة محتفظة باتصال pool يمرر mgr
    // المعاملة؛ الدالة لازم تشتغل عليه بنفس النتيجة.
    interface VendorRow {
      id: string;
      ownerId: string;
      activityFrozen: boolean;
    }
    interface TeamRow {
      id: string;
      status: string;
      permissions: string[];
      permissionWindows: unknown[];
      expiresAt: null;
    }
    const mgrLike = (vendor: VendorRow, teamRow: TeamRow | null): DataSource =>
      ({
        getRepository: (entity: unknown) => ({
          findOne: (): Promise<VendorRow | TeamRow | null> =>
            Promise.resolve(
              entity === Vendor
                ? vendor
                : entity === VendorTeamMember
                  ? teamRow
                  : null,
            ),
        }),
      }) as unknown as DataSource;
    const frozen = { id: vendorId, ownerId, activityFrozen: true };
    await expect(
      shouldSuppressFrozenNotification(
        mgrLike(frozen, null),
        ownerId,
        'order',
        { vendorId },
      ),
    ).resolves.toBe(true);
    await expect(
      shouldSuppressFrozenNotification(
        mgrLike(frozen, {
          id: 't1',
          status: 'active',
          permissions: [],
          permissionWindows: [],
          expiresAt: null,
        }),
        '33333333-3333-4333-8333-333333333333',
        'order',
        { vendorId },
      ),
    ).resolves.toBe(true);
    await expect(
      shouldSuppressFrozenNotification(
        mgrLike({ ...frozen, activityFrozen: false }, null),
        ownerId,
        'order',
        { vendorId },
      ),
    ).resolves.toBe(false);
    await expect(
      shouldSuppressFrozenNotification(
        mgrLike(frozen, null),
        ownerId,
        'commission_due_reminder',
        { vendorId },
      ),
    ).resolves.toBe(false);
  });
  it('isActivityFrozen يقرأ العلم بس', () => {
    expect(isActivityFrozen({ activityFrozen: true })).toBe(true);
    expect(isActivityFrozen({ activityFrozen: false })).toBe(false);
    expect(isActivityFrozen(null)).toBe(false);
    expect(isActivityFrozen(undefined)).toBe(false);
  });
  it('assertActivityNotFrozen: المجمّد يترفض عربيًا، والمستثنى وغير المجمّد يعدّوا', () => {
    expect(() => assertActivityNotFrozen({ activityFrozen: true })).toThrow(
      /مجمّد/,
    );
    expect(() =>
      assertActivityNotFrozen({ activityFrozen: true }, true),
    ).not.toThrow();
    expect(() =>
      assertActivityNotFrozen({ activityFrozen: false }),
    ).not.toThrow();
    expect(() => assertActivityNotFrozen(null)).not.toThrow();
    expect(() => assertActivityNotFrozen(undefined)).not.toThrow();
  });
});
