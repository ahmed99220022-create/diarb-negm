// Global roles & permissions slice (ChatGPT plan, Ahmed approved
// 2026-12-15): principal-role presets, employee templates, timed
// enable/disable overrides, and the self-dealing guard they rely on.
import {
  STAFF_ROLE_DEFS, EMPLOYEE_ROLE_TEMPLATES, PRINCIPAL_ROLES,
  employeeTemplatePermissions, isGrantablePermission,
} from './role-permissions';
import {
  normalizeTimedOverrides, resolveTimedOption, isOptionEnabled,
  applyTimedPermissionOverrides,
} from './timed-options';
import { TEAM_GRANTABLE_PERMISSIONS, effectivePermissions, assertNotSelfDealing } from './rbac';
import { User, Employee, RoleEntity, Vendor, Courier, AppConfig } from './entities';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const HOUR = 3600_000;

describe('principal roles & platform presets', () => {
  it('names exactly the 8 principal roles', () => {
    expect(PRINCIPAL_ROLES.map((r) => r.key)).toEqual([
      'platform_super_admin', 'platform_operations_manager',
      'platform_finance_manager', 'vendor_owner', 'vendor_manager',
      'employee', 'customer', 'courier',
    ]);
  });
  it('operations and finance presets exist and are grantable-only', () => {
    for (const name of ['role-operations-manager', 'role-finance-manager']) {
      const def = STAFF_ROLE_DEFS.find((d) => d.name === name);
      expect(def).toBeTruthy();
      for (const code of def!.permissions) {
        expect(isGrantablePermission(code)).toBe(true);
        expect(code).not.toBe('*');
      }
    }
  });
  it('separation of duties: ops touches no money, finance approves nobody', () => {
    const ops = STAFF_ROLE_DEFS.find((d) => d.name === 'role-operations-manager')!.permissions;
    const fin = STAFF_ROLE_DEFS.find((d) => d.name === 'role-finance-manager')!.permissions;
    for (const money of ['admin.reports', 'refunds.execute', 'budget.manage',
      'expenses.manage', 'wallet.view', 'subscriptions.manage']) {
      expect(ops).not.toContain(money);
    }
    for (const approval of ['vendors.approve', 'couriers.approve',
      'categories.manage', 'employees.manage', 'tickets.manage']) {
      expect(fin).not.toContain(approval);
    }
    // Neither preset can grant permissions or destroy records.
    for (const perms of [ops, fin]) {
      for (const banned of ['admin.users', 'admin.roles', 'admin.config',
        'admin.reset', 'admin.backup', 'vendor_team.manage']) {
        expect(perms).not.toContain(banned);
      }
      expect(perms.some((c) => c.endsWith('.delete'))).toBe(false);
    }
  });
});

describe('employee role templates', () => {
  it('covers sales/receptionist/supervisor/accountant/cashier/manager/staff', () => {
    expect(Object.keys(EMPLOYEE_ROLE_TEMPLATES).sort()).toEqual(
      ['accountant', 'cashier', 'manager', 'receptionist', 'sales', 'staff', 'supervisor']);
  });
  it('every template code is team-grantable and none grants permissions', () => {
    for (const [role, t] of Object.entries(EMPLOYEE_ROLE_TEMPLATES)) {
      for (const code of t.permissions) {
        expect(TEAM_GRANTABLE_PERMISSIONS.has(code)).toBe(true);
      }
      expect(t.permissions).not.toContain('vendor_team.manage');
      expect(t.permissions).not.toContain('vendors.update_own');
      expect(employeeTemplatePermissions(role)).toEqual(t.permissions);
    }
    expect(employeeTemplatePermissions('courier')).toBeNull();
  });
  it('cashier confirms receipts, accountant only reads money', () => {
    expect(EMPLOYEE_ROLE_TEMPLATES.cashier.permissions).toContain('orders.confirm_payment');
    expect(EMPLOYEE_ROLE_TEMPLATES.accountant.permissions).not.toContain('orders.confirm_payment');
    expect(EMPLOYEE_ROLE_TEMPLATES.accountant.permissions).toContain('payments.view');
    expect(EMPLOYEE_ROLE_TEMPLATES.receptionist.permissions).not.toContain('payments.view');
  });
});

describe('timed enable/disable overrides', () => {
  const base = { key: 'permission:orders.confirm_payment', scope: 'user' as const, scopeId: 'u1' };
  it('enable-for-duration applies inside the window only', () => {
    const o = normalizeTimedOverrides([{ ...base, state: 'enabled',
      startsAt: new Date(NOW - HOUR).toISOString(), endsAt: new Date(NOW + HOUR).toISOString() }]);
    expect(resolveTimedOption(o, base.key, { userId: 'u1' }, NOW)).toBe('enabled');
    expect(resolveTimedOption(o, base.key, { userId: 'u1' }, NOW + 2 * HOUR)).toBeNull();
    expect(resolveTimedOption(o, base.key, { userId: 'u2' }, NOW)).toBeNull();
  });
  it('disable-for-duration and future start are inert outside the window', () => {
    const o = normalizeTimedOverrides([{ ...base, state: 'disabled',
      startsAt: new Date(NOW + HOUR).toISOString(), endsAt: null }]);
    expect(isOptionEnabled(o, base.key, { userId: 'u1' }, true, NOW)).toBe(true);
    expect(isOptionEnabled(o, base.key, { userId: 'u1' }, true, NOW + 2 * HOUR)).toBe(false);
  });
  it('precedence user > vendor > platform', () => {
    const o = normalizeTimedOverrides([
      { key: 'feature:x', scope: 'platform', scopeId: null, state: 'disabled' },
      { key: 'feature:x', scope: 'vendor', scopeId: 'v1', state: 'enabled' },
      { key: 'feature:x', scope: 'user', scopeId: 'u1', state: 'disabled' },
    ]);
    expect(resolveTimedOption(o, 'feature:x', { userId: 'u1', vendorId: 'v1' }, NOW)).toBe('disabled');
    expect(resolveTimedOption(o, 'feature:x', { userId: 'u2', vendorId: 'v1' }, NOW)).toBe('enabled');
    expect(resolveTimedOption(o, 'feature:x', { userId: 'u2', vendorId: 'v2' }, NOW)).toBe('disabled');
  });
  it('rejects bad windows, scopes and duplicate stacking (last wins)', () => {
    expect(() => normalizeTimedOverrides([{ ...base, state: 'enabled',
      startsAt: new Date(NOW).toISOString(), endsAt: new Date(NOW).toISOString() }])).toThrow();
    expect(() => normalizeTimedOverrides([{ key: 'x', scope: 'user', state: 'enabled' }])).toThrow();
    expect(() => normalizeTimedOverrides([{ key: 'x', scope: 'platform', state: 'maybe' }])).toThrow();
    const o = normalizeTimedOverrides([
      { ...base, state: 'enabled' }, { ...base, state: 'disabled' },
    ]);
    expect(o).toHaveLength(1);
    expect(o[0].state).toBe('disabled');
  });
  it('deny strips both lists; grant never widens custom-role gates or forbidden codes', () => {
    const o = normalizeTimedOverrides([
      { key: 'permission:orders.view', scope: 'platform', scopeId: null, state: 'disabled' },
      { key: 'permission:refunds.execute', scope: 'user', scopeId: 'u1', state: 'enabled' },
      { key: 'permission:admin.reset', scope: 'user', scopeId: 'u1', state: 'enabled' },
    ]);
    const r = applyTimedPermissionOverrides(
      ['orders.view', 'bookings.view'], ['orders.view'], o, { userId: 'u1' }, NOW);
    expect(r.permissions).toEqual(['bookings.view', 'refunds.execute']);
    expect(r.customRolePermissions).toEqual([]);
    // Owner identity untouched.
    const owner = applyTimedPermissionOverrides(['*'], ['*'], o, { userId: 'u1' }, NOW);
    expect(owner.permissions).toEqual(['*']);
  });
});

describe('effectivePermissions applies timed overrides', () => {
  function mockDs(overrides: unknown, userRow: Record<string, unknown>) {
    const repos: Record<string, any> = {
      [User.name]: { findOne: async () => userRow },
      [Employee.name]: { findOne: async () => null },
      [Vendor.name]: { count: async () => 0 },
      [Courier.name]: { count: async () => 0 },
      [RoleEntity.name]: { find: async () => [], findOne: async () => null },
      [AppConfig.name]: { findOne: async () => ({ value: overrides }) },
    };
    return { getRepository: (e: any) => repos[e.name] } as any;
  }
  it('platform disable removes a base code; expired disable does not', async () => {
    const user = { id: 'u1', status: 'active', role: 'customer', customRoleId: null, scopeVendorId: null };
    const active = [{ key: 'permission:orders.create', scope: 'platform', scopeId: null, state: 'disabled' }];
    const eff = await effectivePermissions(mockDs(active, user), { id: 'u1' } as any);
    expect(eff.permissions).not.toContain('orders.create');
    expect(eff.permissions).toContain('orders.view');
    const expired = [{ ...active[0], endsAt: new Date(Date.now() - HOUR).toISOString() }];
    const eff2 = await effectivePermissions(mockDs(expired, user), { id: 'u1' } as any);
    expect(eff2.permissions).toContain('orders.create');
  });
  it('a timed grant never revives a suspended user', async () => {
    const user = { id: 'u1', status: 'suspended', role: 'customer', customRoleId: null, scopeVendorId: null };
    const grant = [{ key: 'permission:orders.view', scope: 'user', scopeId: 'u1', state: 'enabled' }];
    const eff = await effectivePermissions(mockDs(grant, user), { id: 'u1' } as any);
    expect(eff.permissions).toEqual([]);
  });
});

describe('assertNotSelfDealing (self-approval guard)', () => {
  const dsWithRole = (role: string) => ({
    getRepository: () => ({ findOne: async () => ({ id: 'u1', role }) }),
  }) as any;
  it('blocks a delegate deciding his own money, exempts the owner', async () => {
    await expect(assertNotSelfDealing(dsWithRole('customer'), { id: 'u1' } as any, 'u1'))
      .rejects.toThrow();
    await expect(assertNotSelfDealing(dsWithRole('admin'), { id: 'u1' } as any, 'u1'))
      .resolves.toBeUndefined();
    await expect(assertNotSelfDealing(dsWithRole('customer'), { id: 'u1' } as any, 'u2'))
      .resolves.toBeUndefined();
  });
});
