// Unit tests — audit-format.ts (F12: login audit rows + Cairo time).
// Pure functions — no Nest, no DB.
import {
  LOGIN_AUDIT_ACTION, formatCairoDateTime, actorRoleLabel, buildLoginAuditRow,
} from './audit-format';

describe('audit-format — Cairo timestamp (F12c)', () => {
  it('formats a UTC instant on the fixed +03 platform clock (Part-B بند 6)', () => {
    // 2026-12-07 18:22 +03 (auditor wall clock) — was 17:22 under
    // Africa/Cairo (+02 in December); the platform clock is +03 now.
    expect(formatCairoDateTime(new Date('2026-12-07T15:22:00.000Z')))
      .toBe('2026-12-07 18:22');
    expect(formatCairoDateTime('2026-12-07T15:19:00.000Z'))
      .toBe('2026-12-07 18:19');
  });
  it('midnight rolls to the next +03 day', () => {
    expect(formatCairoDateTime(new Date('2026-12-07T22:00:00.000Z')))
      .toBe('2026-12-08 01:00');
  });
  it('empty / invalid values fall back to the old slice behaviour', () => {
    expect(formatCairoDateTime(null)).toBe('');
    expect(formatCairoDateTime(undefined)).toBe('');
    expect(formatCairoDateTime('not-a-date')).toBe('not-a-date');
  });
});

describe('audit-format — actor role label (F12b)', () => {
  it('prefers the employee job title, then the custom role name, then the base role', () => {
    expect(actorRoleLabel({ role: 'customer', customRoleName: 'role-accountant', jobTitle: 'موظفة استقبال' }))
      .toBe('موظفة استقبال');
    expect(actorRoleLabel({ role: 'customer', customRoleName: 'role-accountant', jobTitle: null }))
      .toBe('role-accountant');
    expect(actorRoleLabel({ role: 'admin' })).toBe('admin');
    expect(actorRoleLabel({ role: 'customer', customRoleName: '  ', jobTitle: '  ' })).toBe('customer');
  });
});

describe('audit-format — login audit row (F12a)', () => {
  it('uses the stable user.login action with name + role + method', () => {
    expect(LOGIN_AUDIT_ACTION).toBe('user.login');
    const row = buildLoginAuditRow({
      userId: 'u-1', fullName: 'منى عبد الله', role: 'customer',
      customRoleName: 'vendor_receptionist', jobTitle: 'موظفة استقبال',
      method: 'phone',
    });
    expect(row).toEqual({
      actorId: 'u-1',
      actorName: 'منى عبد الله',
      actorRole: 'موظفة استقبال',
      action: 'user.login',
      resourceType: 'user',
      resourceId: 'u-1',
      details: { method: 'phone' },
    });
  });
  it('impersonation records who impersonated, never a password or code', () => {
    const row = buildLoginAuditRow({
      userId: 'u-2', fullName: 'موظف اختبار محاسب', role: 'customer',
      customRoleName: 'role-accountant', method: 'impersonate',
      impersonatedBy: 'admin-1', impersonatedByName: 'أحمد — مالك المنصة',
    });
    expect(row.details).toEqual({
      method: 'impersonate', impersonated: true,
      impersonatedBy: 'admin-1', impersonatedByName: 'أحمد — مالك المنصة',
    });
    expect(JSON.stringify(row)).not.toMatch(/password|code|temp/i);
  });
});
