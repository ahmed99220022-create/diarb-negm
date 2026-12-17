// Unit tests — audit-format.ts (F12: login audit rows + Cairo time).
// Pure functions — no Nest, no DB.
import {
  LOGIN_AUDIT_ACTION,
  formatCairoDateTime,
  actorRoleLabel,
  buildLoginAuditRow,
} from './audit-format';

describe('audit-format — Cairo timestamp (F12c)', () => {
  it('formats a UTC instant as Cairo wall time (+02 in December)', () => {
    // 2026-12-07 18:22 +03 (auditor wall clock) == 17:22 +02 Cairo.
    expect(formatCairoDateTime(new Date('2026-12-07T15:22:00.000Z'))).toBe(
      '2026-12-07 17:22',
    );
    expect(formatCairoDateTime('2026-12-07T15:19:00.000Z')).toBe(
      '2026-12-07 17:19',
    );
  });
  it('follows Cairo DST: +03 in July, +02 in December', () => {
    // Same 01:29 UTC instant — 04:29 in July (DST), 03:29 in December.
    expect(formatCairoDateTime(new Date('2026-07-09T01:29:00.000Z'))).toBe(
      '2026-07-09 04:29',
    );
    expect(formatCairoDateTime(new Date('2026-12-09T01:29:00.000Z'))).toBe(
      '2026-12-09 03:29',
    );
  });
  it('midnight stays on the same Cairo day (no 24:00)', () => {
    expect(formatCairoDateTime(new Date('2026-12-07T22:00:00.000Z'))).toBe(
      '2026-12-08 00:00',
    );
  });
  it('empty / invalid values fall back to the old slice behaviour', () => {
    expect(formatCairoDateTime(null)).toBe('');
    expect(formatCairoDateTime(undefined)).toBe('');
    expect(formatCairoDateTime('not-a-date')).toBe('not-a-date');
  });
});

describe('audit-format — actor role label (F12b)', () => {
  it('prefers the employee job title, then the custom role name, then the base role', () => {
    expect(
      actorRoleLabel({
        role: 'customer',
        customRoleName: 'role-accountant',
        jobTitle: 'موظفة استقبال',
      }),
    ).toBe('موظفة استقبال');
    expect(
      actorRoleLabel({
        role: 'customer',
        customRoleName: 'role-accountant',
        jobTitle: null,
      }),
    ).toBe('role-accountant');
    expect(actorRoleLabel({ role: 'admin' })).toBe('admin');
    expect(
      actorRoleLabel({
        role: 'customer',
        customRoleName: '  ',
        jobTitle: '  ',
      }),
    ).toBe('customer');
  });
});

describe('audit-format — login audit row (F12a)', () => {
  it('uses the stable user.login action with name + role + method', () => {
    expect(LOGIN_AUDIT_ACTION).toBe('user.login');
    const row = buildLoginAuditRow({
      userId: 'u-1',
      fullName: 'منى عبد الله',
      role: 'customer',
      customRoleName: 'vendor_receptionist',
      jobTitle: 'موظفة استقبال',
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
      userId: 'u-2',
      fullName: 'موظف اختبار محاسب',
      role: 'customer',
      customRoleName: 'role-accountant',
      method: 'impersonate',
      impersonatedBy: 'admin-1',
      impersonatedByName: 'أحمد — مالك المنصة',
    });
    expect(row.details).toEqual({
      method: 'impersonate',
      impersonated: true,
      impersonatedBy: 'admin-1',
      impersonatedByName: 'أحمد — مالك المنصة',
    });
    expect(JSON.stringify(row)).not.toMatch(/password|code|temp/i);
  });
});
