// Global roles & permissions slice (ChatGPT plan, Ahmed approved
// 2026-12-15): principal-role presets, employee templates, timed
// enable/disable via the one option_toggles registry, self-dealing guard.
import {
  STAFF_ROLE_DEFS, EMPLOYEE_ROLE_TEMPLATES, PRINCIPAL_ROLES,
  employeeTemplatePermissions, isGrantablePermission,
} from './role-permissions';
import { TEAM_GRANTABLE_PERMISSIONS, effectivePermissions, assertNotSelfDealing } from './rbac';
import { User, Employee, RoleEntity, Vendor, Courier, OptionToggle } from './entities';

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

describe('effectivePermissions applies option-toggle vetoes (one registry)', () => {
  function mockDs(toggleRows: unknown[], userRow: Record<string, unknown>) {
    const repos: Record<string, any> = {
      [User.name]: { findOne: async () => userRow },
      [Employee.name]: { findOne: async () => null },
      [Vendor.name]: { count: async () => 0 },
      [Courier.name]: { count: async () => 0 },
      [RoleEntity.name]: { find: async () => [], findOne: async () => null },
      [OptionToggle.name]: { find: async () => toggleRows },
    };
    return { getRepository: (e: any) => repos[e.name] } as any;
  }
  it('global disable removes a base code; expired disable does not', async () => {
    const user = { id: 'u1', status: 'active', role: 'customer', customRoleId: null, scopeVendorId: null };
    const active = [{ optionKey: 'orders.create', scope: 'global', scopeId: '', enabled: false, revertTo: null, expiresAt: null }];
    const eff = await effectivePermissions(mockDs(active, user), { id: 'u1' } as any);
    expect(eff.permissions).not.toContain('orders.create');
    expect(eff.permissions).toContain('orders.view');
    const expired = [{ ...active[0], expiresAt: new Date(Date.now() - HOUR) }];
    const eff2 = await effectivePermissions(mockDs(expired, user), { id: 'u1' } as any);
    expect(eff2.permissions).toContain('orders.create');
  });
  it('an enable never revives a suspended user or manufactures a code', async () => {
    const suspended = { id: 'u1', status: 'suspended', role: 'customer', customRoleId: null, scopeVendorId: null };
    const grant = [{ optionKey: 'orders.view', scope: 'user', scopeId: 'u1', enabled: true, revertTo: null, expiresAt: null }];
    const eff = await effectivePermissions(mockDs(grant, suspended), { id: 'u1' } as any);
    expect(eff.permissions).toEqual([]);
    const customer = { id: 'u1', status: 'active', role: 'customer', customRoleId: null, scopeVendorId: null };
    const eff2 = await effectivePermissions(mockDs(
      [{ optionKey: 'admin.reset', scope: 'user', scopeId: 'u1', enabled: true, revertTo: null, expiresAt: null }],
      customer), { id: 'u1' } as any);
    expect(eff2.permissions).not.toContain('admin.reset');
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
