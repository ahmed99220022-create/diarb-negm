// صلاحيات الفريق القابلة للمنح (فكرة 2 — توضيحات أحمد 2026-12-10):
// التاجر/الشركة له كامل الصلاحية يدي صلاحيات إيه ولمين ضمن جانب
// التاجر، وadmin-only محجوبة عند الكتابة أصلًا.
import { TEAM_GRANTABLE_PERMISSIONS, validateTeamPermissions } from './rbac';
import { WORK_NOTIFICATION_TYPES, mirrorEventKey } from './company-notify';

describe('validateTeamPermissions', () => {
  it('صلاحيات جانب التاجر والمندوب قابلة للمنح', () => {
    expect(validateTeamPermissions(['orders.view', 'deliveries.accept', 'vendor_team.manage']))
      .toEqual(['orders.view', 'deliveries.accept', 'vendor_team.manage']);
  });
  it('admin-only مرفوضة', () => {
    for (const p of ['refunds.execute', 'admin.reports', 'couriers.approve', 'vendors.approve', '*', 'deliveries.delete', 'coupons.manage']) {
      expect(() => validateTeamPermissions([p])).toThrow();
      expect(TEAM_GRANTABLE_PERMISSIONS.has(p)).toBe(false);
    }
  });
  it('المجهولة مرفوضة والتكرار يتشال والفاضي = بلا صلاحيات', () => {
    expect(() => validateTeamPermissions(['orders.fly'])).toThrow();
    expect(validateTeamPermissions(['orders.view', 'orders.view'])).toEqual(['orders.view']);
    expect(validateTeamPermissions(undefined)).toEqual([]);
    expect(validateTeamPermissions([])).toEqual([]);
  });
});

describe('إشعارات الشغل المزدوجة', () => {
  it('أنواع الشغل تتمسّخ للشركة والشخصية لا', () => {
    for (const t of ['delivery', 'courier', 'courier_company', 'team', 'order']) {
      expect(WORK_NOTIFICATION_TYPES.has(t)).toBe(true);
    }
    for (const t of ['wallet', 'refund', 'account', 'subscription']) {
      expect(WORK_NOTIFICATION_TYPES.has(t)).toBe(false);
    }
  });
  it('مفتاح الحدث هوية كيان+مرحلة لا عنوان: نفس المرحلة يطابق ولو اختلف العنوان/النوع', () => {
    // R4-D454: «طلب جديد» للصاحب و«تم استلام طلبك» للعميل حدث واحد.
    const a = mirrorEventKey('order', { orderId: 'o1' }, 'awaiting_payment_confirmation/pending_cod');
    const b = mirrorEventKey('order', { orderId: 'o1' }, 'awaiting_payment_confirmation/pending_cod');
    const c = mirrorEventKey('delivery', { deliveryId: 'd1' }, 'pending');
    const d = mirrorEventKey('delivery', { deliveryId: 'd1' }, 'accepted');
    expect(a).toBe(b);
    expect(c).not.toBe(d); // مرحلة تانية لنفس الكيان حدث مختلف
    expect(mirrorEventKey('team', {})).toBeNull();
  });
});
