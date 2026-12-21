// صلاحيات الفريق القابلة للمنح (فكرة 2 — توضيحات أحمد 2026-12-10؛
// سياسة 2026-12-15: «كل تاجر يقدر يدي أي صلاحيات لأي موظف عنده»):
// التاجر يمنح موظفيه أي صلاحية تخص نشاطه هو — بما فيها
// coupons.manage/refunds.execute/ads.* scoped لصفوف نشاطه —
// وصلاحيات المنصة (admin.* وsubscriptions.manage وvendors.manage
// وأخواتها) محجوبة عند الكتابة أصلًا.
import { TEAM_GRANTABLE_PERMISSIONS, validateTeamPermissions } from './rbac';
import { WORK_NOTIFICATION_TYPES, mirrorEventKey } from './company-notify';

describe('validateTeamPermissions', () => {
  it('صلاحيات جانب التاجر والمندوب قابلة للمنح', () => {
    expect(
      validateTeamPermissions([
        'orders.view',
        'deliveries.accept',
        'vendor_team.manage',
      ]),
    ).toEqual(['orders.view', 'deliveries.accept', 'vendor_team.manage']);
  });
  it('صلاحيات النشاط نفسه قابلة للمنح (2026-12-15): كوبونات/استرداد/إعلانات/حذف', () => {
    const own = [
      'coupons.manage',
      'refunds.execute',
      'ads.view',
      'ads.create',
      'ads.manage',
      'ads.delete',
      'orders.delete',
      'bookings.delete',
      'deliveries.delete',
      'service_requests.delete',
    ];
    expect(validateTeamPermissions(own)).toEqual(own);
    for (const p of own) expect(TEAM_GRANTABLE_PERMISSIONS.has(p)).toBe(true);
  });
  it('صلاحيات المنصة مرفوضة', () => {
    for (const p of [
      'admin.reports',
      'admin.config',
      'admin.roles',
      'subscriptions.manage',
      'vendors.manage',
      'vendors.approve',
      // reviews-extra P1-4: the reviewed activity's team never
      // deletes its own public reviews.
      'reviews.delete',
      'couriers.approve',
      'couriers.manage',
      '*',
    ]) {
      expect(() => validateTeamPermissions([p])).toThrow();
      expect(TEAM_GRANTABLE_PERMISSIONS.has(p)).toBe(false);
    }
  });
  it('المجهولة مرفوضة والتكرار يتشال والفاضي = بلا صلاحيات', () => {
    expect(() => validateTeamPermissions(['orders.fly'])).toThrow();
    expect(validateTeamPermissions(['orders.view', 'orders.view'])).toEqual([
      'orders.view',
    ]);
    expect(validateTeamPermissions(undefined)).toEqual([]);
    expect(validateTeamPermissions([])).toEqual([]);
  });
});

describe('إشعارات الشغل المزدوجة', () => {
  it('أنواع الشغل تتمسّخ للشركة والشخصية لا', () => {
    for (const t of [
      'delivery',
      'courier',
      'courier_company',
      'team',
      'order',
    ]) {
      expect(WORK_NOTIFICATION_TYPES.has(t)).toBe(true);
    }
    for (const t of ['wallet', 'refund', 'account', 'subscription']) {
      expect(WORK_NOTIFICATION_TYPES.has(t)).toBe(false);
    }
  });
  it('مفتاح الحدث هوية كيان+مرحلة لا عنوان: نفس المرحلة يطابق ولو اختلف العنوان/النوع', () => {
    // R4-D454: «طلب جديد» للصاحب و«تم استلام طلبك» للعميل حدث واحد.
    const a = mirrorEventKey(
      'order',
      { orderId: 'o1' },
      'awaiting_payment_confirmation/pending_cod',
    );
    const b = mirrorEventKey(
      'order',
      { orderId: 'o1' },
      'awaiting_payment_confirmation/pending_cod',
    );
    const c = mirrorEventKey('delivery', { deliveryId: 'd1' }, 'pending');
    const d = mirrorEventKey('delivery', { deliveryId: 'd1' }, 'accepted');
    expect(a).toBe(b);
    expect(c).not.toBe(d); // مرحلة تانية لنفس الكيان حدث مختلف
    expect(mirrorEventKey('team', {})).toBeNull();
  });
});
