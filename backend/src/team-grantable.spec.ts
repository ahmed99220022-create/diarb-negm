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
  it('مفتاح الحدث يفرّق أحداث نفس المهمة ويطابق نفس البث', () => {
    const a = mirrorEventKey('delivery', 'مهمة توصيل جديدة متاحة', { deliveryId: 'd1' });
    const b = mirrorEventKey('delivery', 'مهمة توصيل جديدة متاحة', { deliveryId: 'd1' });
    const c = mirrorEventKey('delivery', 'تم قبول الطلب', { deliveryId: 'd1' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(mirrorEventKey('team', 'x', {})).toBeNull();
  });
});
